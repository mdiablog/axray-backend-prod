/**
 * app.js — AXray Backend
 * Servidor Express principal con autenticación Firebase Admin
 * Deploy en Render.com | DB: MongoDB Atlas (con fallback en memoria local)
 * IA: Gemini-First via ai-handler-gem.js
 *
 * Endpoints:
 *   GET  /health                        → Estado del servidor
 *   POST /api/diagnosticos              → Crear diagnóstico (async background)
 *   GET  /api/diagnosticos/:id          → Consultar estado y resultado
 *   GET  /api/diagnosticos/usuario/:uid → Historial del usuario
 */

import express     from 'express';
import cors        from 'cors';
import dotenv      from 'dotenv';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join }  from 'path';
import admin       from 'firebase-admin';
import { v4 as uuidv4 }  from 'uuid';

import { conectarMongoDB, Diagnostico, Lead } from './database.js';
import { generarDiagnosticoAxray }            from './ai-handler-gem.js';
import { analizarSitioWeb }                   from './scraper.js';
import { rastrearPresenciaOnline }            from './searcher.js';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname  = dirname(__filename);

// ──────────────────────────────────────────────
// FALLBACK EN MEMORIA (cuando Atlas no está disponible)
// ──────────────────────────────────────────────
let useInMemoryFallback = false;
const inMemoryDiagnosticos = new Map(); // diagnosticoId → objeto plano
const inMemoryLeads        = new Map(); // userId → objeto plano

/**
 * Intenta conectar a MongoDB. Si falla 3 veces, activa fallback en memoria.
 */
async function asegurarConexionDB() {
    if (useInMemoryFallback) return; // ya en modo local
    try {
        await conectarMongoDB();
    } catch (err) {
        console.warn('[AXray DB] ⚠️  Atlas no disponible. Activando modo en-memoria:', err.message);
        useInMemoryFallback = true;
    }
}

// ──────────────────────────────────────────────
// INICIALIZAR FIREBASE ADMIN
// ──────────────────────────────────────────────
let firebaseApp;
try {
    // Intentar cargar desde archivo JSON (desarrollo local)
    const saPath = join(__dirname, '..', 'axray-68552-firebase-adminsdk-fbsvc-92da752cec.json');
    let credential;
    try {
        const serviceAccount = JSON.parse(readFileSync(saPath, 'utf8'));
        credential = admin.credential.cert(serviceAccount);
        console.log('[AXray] Firebase Admin cargado desde JSON local.');
    } catch (_) {
        // En Render: cargar desde variables de entorno
        credential = admin.credential.cert({
            projectId:   process.env.FIREBASE_PROJECT_ID,
            clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
            privateKey:  process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, '\n'),
        });
        console.log('[AXray] Firebase Admin cargado desde env vars (Render).');
    }
    firebaseApp = admin.initializeApp({ credential });
    console.log('[AXray] ✅ Firebase Admin inicializado — Proyecto: axray-68552');
} catch (err) {
    console.error('[AXray] ❌ Error inicializando Firebase Admin:', err.message);
    process.exit(1);
}

// ──────────────────────────────────────────────
// CONFIGURAR EXPRESS
// ──────────────────────────────────────────────
const app  = express();
const PORT = process.env.PORT || 3001;

const allowedOrigins = [
    'https://apexconsilium.com',
    'https://www.apexconsilium.com',
    'http://localhost:3000',
    'http://127.0.0.1:3000'
];
if (process.env.ALLOWED_ORIGINS) {
    process.env.ALLOWED_ORIGINS.split(',').forEach(o => {
        if (!allowedOrigins.includes(o.trim())) allowedOrigins.push(o.trim());
    });
}

// En desarrollo local, permitir cualquier origen localhost/127.0.0.1
const isDev = (process.env.NODE_ENV === 'development' || !process.env.NODE_ENV);

app.use(cors({
    origin: (origin, cb) => {
        // Sin origen (curl, server-side) → siempre OK
        if (!origin) return cb(null, true);
        
        // Orígenes de producción permitidos explícitamente
        if (allowedOrigins.includes(origin)) return cb(null, true);
        
        // En desarrollo, permitir cualquier localhost o 127.0.0.1 (cualquier puerto)
        if (isDev && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return cb(null, true);
        
        // En lugar de arrojar error (que causa 500), bloqueamos el CORS suavemente
        console.warn(`[CORS Blocked] Origen no permitido: ${origin}`);
        cb(null, false);
    },
    methods:     ['GET', 'POST', 'OPTIONS'],
    credentials: true,
}));
app.use(express.json({ limit: '1mb' }));

// ──────────────────────────────────────────────
// MIDDLEWARE: Verificar Firebase ID Token
// ──────────────────────────────────────────────
async function verificarToken(req, res, next) {
    const authHeader = req.headers.authorization || '';
    const token      = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;

    if (!token) {
        return res.status(401).json({ error: 'Token de autenticación requerido.' });
    }

    // SOPORTE DE TOKEN ADMINISTRATIVO ESTÁTICO (Global & Local)
    if (token === 'ApexConsiliumAdmin2026!!') {
        req.usuario = {
            uid: 'admin-uid',
            email: 'admin@apexconsilium.com',
            name: 'Administrador de APEX Consilium',
            isAdmin: true
        };
        return next();
    }

    // DESARROLLO LOCAL: Permitir bypass con mock-token si está en desarrollo
    if ((process.env.NODE_ENV === 'development' || !process.env.NODE_ENV) && token.startsWith('mock-token')) {
        req.usuario = {
            uid: 'mock-uid-123',
            email: 'test-lead-local@apexconsilium.com',
            name: 'Lead de Desarrollo Local'
        };
        return next();
    }

    try {
        const decoded = await admin.auth().verifyIdToken(token);
        req.usuario   = decoded;                     // { uid, email, name, ... }
        next();
    } catch (err) {
        console.error('[AXray Auth] Token inválido:', err.message);
        return res.status(403).json({ error: 'Token inválido o expirado.' });
    }
}

// ──────────────────────────────────────────────
// HELPERS: Persistencia con fallback en memoria
// ──────────────────────────────────────────────

/** Guarda o actualiza un diagnóstico (Atlas o memoria) */
async function saveDiagnostico(data) {
    if (useInMemoryFallback) {
        const existing = inMemoryDiagnosticos.get(data.diagnosticoId) || {};
        const merged   = { ...existing, ...data, updatedAt: new Date() };
        inMemoryDiagnosticos.set(data.diagnosticoId, merged);
        return merged;
    }
    // Mongoose
    let doc = await Diagnostico.findOne({ diagnosticoId: data.diagnosticoId });
    if (doc) {
        Object.assign(doc, data);
        doc.updatedAt = new Date();
        await doc.save();
        return doc;
    } else {
        doc = new Diagnostico(data);
        await doc.save();
        return doc;
    }
}

/** Busca un diagnóstico por ID */
async function findDiagnostico(diagnosticoId) {
    if (useInMemoryFallback) {
        return inMemoryDiagnosticos.get(diagnosticoId) || null;
    }
    return Diagnostico.findOne({ diagnosticoId }).lean();
}

/** Busca el historial de diagnósticos de un usuario */
async function findDiagnosticosByUser(userId, limit = 50) {
    if (useInMemoryFallback) {
        const all = [...inMemoryDiagnosticos.values()]
            .filter(d => d.userId === userId)
            .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
            .slice(0, limit);
        return all;
    }
    return Diagnostico
        .find({ userId })
        .sort({ createdAt: -1 })
        .limit(limit)
        .select('diagnosticoId status progreso resultado.businessScore nombreEmpresa industria region url createdAt errorMsg')
        .lean();
}

/** Upsert de Lead */
async function upsertLead(userId, email, nombre) {
    if (useInMemoryFallback) {
        if (!inMemoryLeads.has(userId)) {
            inMemoryLeads.set(userId, { userId, email, nombre: nombre || null, totalDiagnosticos: 0, ultimoDiagnostico: null, createdAt: new Date() });
        }
        return inMemoryLeads.get(userId);
    }
    return Lead.findOneAndUpdate(
        { userId },
        { $setOnInsert: { userId, email, nombre: nombre || null } },
        { upsert: true, new: true }
    );
}

/** Incrementar contador de diagnósticos del lead */
async function incrementLeadDiagnosticos(userId, industria, region) {
    if (useInMemoryFallback) {
        const lead = inMemoryLeads.get(userId);
        if (lead) {
            lead.totalDiagnosticos = (lead.totalDiagnosticos || 0) + 1;
            lead.ultimoDiagnostico = new Date();
            lead.industria = industria;
            lead.region = region;
        }
        return;
    }
    return Lead.findOneAndUpdate(
        { userId },
        {
            $inc: { totalDiagnosticos: 1 },
            $set: { ultimoDiagnostico: new Date(), industria, region },
        },
        { upsert: false }
    );
}

// ──────────────────────────────────────────────
// PIPELINE INTERNO: Ejecutar diagnóstico completo
// ──────────────────────────────────────────────
async function ejecutarPipelineDiagnostico(diagnosticoId) {
    if (global.gc) { console.log('🧹 [GC] Limpiando memoria antes del ciclo AXray...'); global.gc(); }
    let docData;
    try {
        docData = await findDiagnostico(diagnosticoId);
        if (!docData) return;

        const actualizarProgreso = async (progreso, detalle) => {
            const updates = { progreso, detalleEstado: detalle, updatedAt: new Date() };

            if (useInMemoryFallback) {
                const existing = inMemoryDiagnosticos.get(diagnosticoId) || {};
                inMemoryDiagnosticos.set(diagnosticoId, { ...existing, ...updates });
            } else {
                await Diagnostico.findOneAndUpdate(
                    { diagnosticoId },
                    { $set: updates }
                );
            }
            console.log(`[AXray Pipeline] [${diagnosticoId.slice(0,8)}] ${progreso}% — ${detalle}`);
        };

        // Paso 1: Scraping del sitio web (25%)
        await actualizarProgreso(10, 'Rastreando estructura web y meta-tags...');
        const datosWeb = await analizarSitioWeb(docData.url);

        if (useInMemoryFallback) {
            const ex = inMemoryDiagnosticos.get(diagnosticoId) || {};
            inMemoryDiagnosticos.set(diagnosticoId, { ...ex, datosWeb });
        } else {
            await Diagnostico.findOneAndUpdate({ diagnosticoId }, { $set: { datosWeb } });
        }

        await actualizarProgreso(25, 'Sitio web analizado. Buscando presencia social...');

        // Paso 2: Búsqueda de redes sociales (50%)
        const datosRedes = await rastrearPresenciaOnline(
            docData.nombreEmpresa || (docData.descripcion || '').slice(0, 60),
            docData.url,
            docData.industria
        );

        if (useInMemoryFallback) {
            const ex = inMemoryDiagnosticos.get(diagnosticoId) || {};
            inMemoryDiagnosticos.set(diagnosticoId, { ...ex, datosRedes });
        } else {
            await Diagnostico.findOneAndUpdate({ diagnosticoId }, { $set: { datosRedes } });
        }

        await actualizarProgreso(50, 'Presencia social mapeada. Analizando benchmarking regional...');

        // Pequeña pausa simulada de benchmarking (UX)
        await new Promise(r => setTimeout(r, 1500));
        await actualizarProgreso(65, 'Sintetizando vulnerabilidades y plan estratégico por AXray...');

        // Paso 3: Generar diagnóstico con AXray (90%)
        const resultado = await generarDiagnosticoAxray({
            descripcion:  docData.descripcion,
            industria:    docData.industria,
            region:       docData.region,
            url:          docData.url,
            presenciaMercado: docData.presenciaMercado,
            datosWeb,
            datosRedes,
        });

        await actualizarProgreso(90, 'Diagnóstico AXray completado. Guardando reporte...');

        // Paso 4: Finalizar (100%)
        const finalUpdates = {
            status:        'completed',
            progreso:      100,
            detalleEstado: '¡Diagnóstico completado exitosamente!',
            resultado,
            updatedAt:     new Date(),
        };

        if (useInMemoryFallback) {
            const ex = inMemoryDiagnosticos.get(diagnosticoId) || {};
            inMemoryDiagnosticos.set(diagnosticoId, { ...ex, ...finalUpdates });
        } else {
            await Diagnostico.findOneAndUpdate({ diagnosticoId }, { $set: finalUpdates });
        }

        // Actualizar perfil de lead
        await incrementLeadDiagnosticos(docData.userId, docData.industria, docData.region);

        console.log(`[AXray Pipeline] ✅ Diagnóstico ${diagnosticoId.slice(0,8)} completado — Score: ${resultado.businessScore}`);
        if (global.gc) { console.log('🧹 [GC] Limpiando memoria después del ciclo AXray...'); global.gc(); }

    } catch (err) {
        console.error(`[AXray Pipeline] ❌ Error en diagnóstico ${diagnosticoId.slice(0,8)}:`, err.message);
        const errorUpdates = {
            status:        'error',
            errorMsg:      err.message,
            detalleEstado: 'Error al procesar el diagnóstico. Intenta de nuevo.',
            updatedAt:     new Date(),
        };

        if (useInMemoryFallback) {
            const ex = inMemoryDiagnosticos.get(diagnosticoId) || {};
            inMemoryDiagnosticos.set(diagnosticoId, { ...ex, ...errorUpdates });
        } else {
            try {
                await Diagnostico.findOneAndUpdate({ diagnosticoId }, { $set: errorUpdates });
            } catch (_) {}
        }
    }
}

// ──────────────────────────────────────────────
// RUTAS
// ──────────────────────────────────────────────

// GET /health — Health check público
app.get('/health', (req, res) => {
    res.json({
        status:    'ALIVE',
        service:   'AXray Backend',
        version:   '2.0.0',
        modo:      useInMemoryFallback ? 'in-memory (Atlas no disponible)' : 'MongoDB Atlas',
        hora:      new Date().toLocaleTimeString('es-MX', { timeZone: 'America/Mexico_City' }),
        timestamp: new Date().toISOString(),
    });
});

// Helper: Normalizar URL/dominio para búsquedas consistentes en caché
function normalizarUrl(inputUrl) {
    if (!inputUrl) return null;
    try {
        let clean = inputUrl.trim().toLowerCase();
        if (!/^https?:\/\//i.test(clean)) {
            clean = 'http://' + clean;
        }
        const parsed = new URL(clean);
        return parsed.hostname.replace(/^www\./i, '');
    } catch (_) {
        return inputUrl.trim().toLowerCase().replace(/^www\./i, '');
    }
}

// POST /api/diagnosticos — Crear nuevo diagnóstico (async)
app.post('/api/diagnosticos', verificarToken, async (req, res) => {
    const { url, descripcion, industria, region, nombreEmpresa, presenciaMercado } = req.body;

    // Validación
    if (!descripcion || !industria || !region) {
        return res.status(400).json({
            error: 'Campos requeridos: descripcion, industria, region.',
        });
    }
    const minDescLength = url ? 20 : 100;
    if (descripcion.length < minDescLength) {
        return res.status(400).json({
            error: `La descripción del negocio debe tener al menos ${minDescLength} caracteres cuando ${url ? 'se proporciona' : 'no se proporciona'} un sitio web.`,
        });
    }

    try {
        // Intentar DB — activa fallback si Atlas no responde
        await asegurarConexionDB();

        const { uid, email } = req.usuario;

        // Upsert del lead
        await upsertLead(uid, email, req.usuario.name);

        // ── CACHE DETERMINÍSTICO (Últimos 7 días, solo si hay Atlas) ──
        let cachedResult = null;
        if (!useInMemoryFallback) {
            const unSemanaAtras = new Date();
            unSemanaAtras.setDate(unSemanaAtras.getDate() - 7);

            let cacheDoc = null;
            if (url) {
                const dominio = normalizarUrl(url);
                if (dominio) {
                    cacheDoc = await Diagnostico.findOne({
                        status: 'completed',
                        url: new RegExp(dominio, 'i'),
                        createdAt: { $gte: unSemanaAtras }
                    }).sort({ createdAt: -1 });
                }
            }
            if (!cacheDoc && nombreEmpresa) {
                cacheDoc = await Diagnostico.findOne({
                    status: 'completed',
                    nombreEmpresa: new RegExp('^' + nombreEmpresa.trim() + '$', 'i'),
                    industria,
                    region,
                    createdAt: { $gte: unSemanaAtras }
                }).sort({ createdAt: -1 });
            }

            if (cacheDoc) {
                console.log(`[AXray Cache] 🎯 Hit para '${nombreEmpresa || url}'.`);
                cachedResult = cacheDoc;
            }
        }

        const diagnosticoId = uuidv4();

        if (cachedResult) {
            const docData = {
                diagnosticoId,
                userId:        uid,
                userEmail:     email,
                url:           url || cachedResult.url,
                descripcion,
                industria,
                region,
                nombreEmpresa: nombreEmpresa || cachedResult.nombreEmpresa,
                presenciaMercado: presenciaMercado || cachedResult.presenciaMercado,
                status:        'completed',
                progreso:      100,
                detalleEstado: '¡Diagnóstico completado exitosamente! (Sincronizado vía caché)',
                datosWeb:      cachedResult.datosWeb,
                datosRedes:    cachedResult.datosRedes,
                resultado:     cachedResult.resultado,
                createdAt:     new Date(),
            };
            await saveDiagnostico(docData);
            await incrementLeadDiagnosticos(uid, industria, region);

            return res.status(202).json({
                success:       true,
                diagnosticoId,
                message:       'Diagnóstico completado instantáneamente desde el historial de caché.',
            });
        }

        // Sin caché: iniciar pipeline normal
        const docData = {
            diagnosticoId,
            userId:        uid,
            userEmail:     email,
            url:           url || null,
            descripcion,
            industria,
            region,
            nombreEmpresa: nombreEmpresa || null,
            presenciaMercado: presenciaMercado || null,
            status:        'processing',
            progreso:      0,
            detalleEstado: 'Diagnóstico en cola...',
            createdAt:     new Date(),
        };
        await saveDiagnostico(docData);

        // Responder inmediatamente (202 Accepted)
        res.status(202).json({
            success:       true,
            diagnosticoId,
            message:       'Diagnóstico iniciado. Consulta el estado con GET /api/diagnosticos/' + diagnosticoId,
        });

        // Ejecutar pipeline en background (sin await)
        ejecutarPipelineDiagnostico(diagnosticoId);

    } catch (err) {
        console.error('[AXray POST /diagnosticos] Error:', err.message);
        res.status(500).json({ error: 'Error interno al iniciar el diagnóstico.' });
    }
});


// GET /api/admin/diagnosticos — Obtener todos los diagnósticos (admin only)
app.get('/api/admin/diagnosticos', verificarToken, async (req, res) => {
    if (!req.usuario.isAdmin) {
        return res.status(403).json({ error: 'Acceso denegado. Se requiere rol de administrador.' });
    }
    try {
        await asegurarConexionDB();
        let docs;
        if (useInMemoryFallback) {
            docs = [...inMemoryDiagnosticos.values()]
                .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
                .slice(0, 100);
        } else {
            docs = await Diagnostico
                .find({})
                .sort({ createdAt: -1 })
                .limit(100)
                .lean();
        }
        res.json({ total: docs.length, diagnosticos: docs });
    } catch (err) {
        console.error('[AXray GET /api/admin/diagnosticos] Error:', err.message);
        res.status(500).json({ error: 'Error al consultar diagnósticos para administración.' });
    }
});

// GET /api/diagnosticos/historial — Historial del usuario autenticado
app.get('/api/diagnosticos/historial', verificarToken, async (req, res) => {
    try {
        await asegurarConexionDB();
        const docs = await findDiagnosticosByUser(req.usuario.uid, 50);
        res.json({ total: docs.length, diagnosticos: docs });
    } catch (err) {
        console.error('[AXray GET /historial] Error:', err.message);
        res.status(500).json({ error: 'Error consultando el historial.' });
    }
});

// GET /api/diagnosticos/usuario/:uid — Historial del usuario
app.get('/api/diagnosticos/usuario/:uid', verificarToken, async (req, res) => {
    const { uid } = req.params;

    // Solo puede ver su propio historial
    if (uid !== req.usuario.uid && !req.usuario.isAdmin) {
        return res.status(403).json({ error: 'No tienes permiso para ver este historial.' });
    }

    try {
        await asegurarConexionDB();
        const docs = await findDiagnosticosByUser(uid, 20);
        res.json({ total: docs.length, diagnosticos: docs });
    } catch (err) {
        console.error('[AXray GET /diagnosticos/usuario] Error:', err.message);
        res.status(500).json({ error: 'Error consultando el historial.' });
    }
});

// GET /api/diagnosticos/:id — Consultar estado y resultado
app.get('/api/diagnosticos/:id', verificarToken, async (req, res) => {
    const { id } = req.params;
    try {
        await asegurarConexionDB();
        const doc = await findDiagnostico(id);

        if (!doc) {
            return res.status(404).json({ error: 'Diagnóstico no encontrado.' });
        }
        // Verificar que el diagnóstico pertenece al usuario autenticado o es admin
        if (doc.userId !== req.usuario.uid && !req.usuario.isAdmin) {
            return res.status(403).json({ error: 'No tienes permiso para ver este diagnóstico.' });
        }

        res.json({
            diagnosticoId: doc.diagnosticoId,
            status:        doc.status,
            progreso:      doc.progreso,
            detalleEstado: doc.detalleEstado,
            resultado:     doc.resultado || null,
            errorMsg:      doc.errorMsg || null,
            createdAt:     doc.createdAt,
            nombreEmpresa: doc.nombreEmpresa || null,
            industria:     doc.industria || null,
            region:        doc.region || null,
            url:           doc.url || null,
            presenciaMercado: doc.presenciaMercado || null,
        });
    } catch (err) {
        console.error('[AXray GET /diagnosticos/:id] Error:', err.message);
        res.status(500).json({ error: 'Error consultando el diagnóstico.' });
    }
});

// 404 catch-all
app.use((req, res) => {
    res.status(404).json({ error: `Ruta no encontrada: ${req.method} ${req.path}` });
});

// Error handler global
app.use((err, req, res, next) => {
    console.error('[AXray] Error no manejado:', err.message);
    res.status(500).json({ error: 'Error interno del servidor.' });
});

// ──────────────────────────────────────────────
// ARRANCAR SERVIDOR
// ──────────────────────────────────────────────
app.listen(PORT, async () => {
    console.log(`\n🚀 AXray Backend ACTIVO → http://localhost:${PORT}`);
    console.log(`   Health check: http://localhost:${PORT}/health`);
    console.log(`   Entorno:      ${process.env.NODE_ENV || 'development'}\n`);

    // Intentar conectar a MongoDB al arrancar
    await asegurarConexionDB();
    if (useInMemoryFallback) {
        console.log('[AXray] 🟡 Modo LOCAL en-memoria activado. Los diagnósticos se guardan en RAM (no persisten al reiniciar).');
    }
});

export default app;
