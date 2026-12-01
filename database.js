/**
 * database.js — AXray Backend
 * Conexión ROBUSTA a MongoDB Atlas + Definición de Esquemas
 * Usando Mongoose ORM con auto-reconexión y retry con backoff
 */

import mongoose from 'mongoose';
import dotenv from 'dotenv';
dotenv.config();

// ──────────────────────────────────────────────
// CONEXIÓN ROBUSTA CON AUTO-RECONEXIÓN
// ──────────────────────────────────────────────
const MONGO_OPTIONS = {
    serverSelectionTimeoutMS: 15000,
    socketTimeoutMS: 45000,
    maxIdleTimeMS: 30000,
    retryWrites: true,
    retryReads: true,
    heartbeatFrequencyMS: 10000,
    // Forzar TLS 1.2+ para evitar errores SSL intermitentes en Atlas
    tls: true,
    tlsAllowInvalidCertificates: false,
};

const MAX_RETRIES = 3;
const BASE_DELAY_MS = 2000;

/**
 * Conectar a MongoDB Atlas con retry automático y backoff exponencial.
 * Si la conexión ya está viva (readyState === 1), retorna inmediatamente.
 * Si está en estado desconectado o error, fuerza reconexión limpia.
 */
export async function conectarMongoDB() {
    const state = mongoose.connection.readyState;
    // 0 = disconnected, 1 = connected, 2 = connecting, 3 = disconnecting

    if (state === 1) return; // Ya conectado y sano
    if (state === 2) {
        // Esperando conexión en curso (otro request ya está conectando)
        await waitForConnection(10000);
        return;
    }

    // Si está en estado 0 (desconectado) o 3 (desconectando), reconectar
    // Primero, cerrar limpiamente cualquier conexión zombi
    if (state === 3) {
        try { await mongoose.disconnect(); } catch (_) { /* ignorar */ }
    }

    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
        try {
            console.log(`[AXray DB] Conectando a MongoDB Atlas (intento ${attempt}/${MAX_RETRIES})...`);
            await mongoose.connect(process.env.MONGODB_URI, MONGO_OPTIONS);
            console.log('[AXray DB] ✅ Conectado a MongoDB Atlas (axray cluster)');
            return;
        } catch (err) {
            console.error(`[AXray DB] ❌ Intento ${attempt} falló: ${err.message}`);

            // Cerrar la conexión fallida para evitar estado zombi
            try { await mongoose.disconnect(); } catch (_) { /* ignorar */ }

            if (attempt < MAX_RETRIES) {
                const delay = BASE_DELAY_MS * Math.pow(2, attempt - 1); // 2s, 4s, 8s
                console.log(`[AXray DB] Reintentando en ${delay}ms...`);
                await new Promise(r => setTimeout(r, delay));
            } else {
                throw new Error(`MongoDB Atlas: No se pudo conectar después de ${MAX_RETRIES} intentos. Último error: ${err.message}`);
            }
        }
    }
}

/**
 * Espera hasta que la conexión en progreso se complete o falle.
 */
function waitForConnection(timeoutMs) {
    return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('Timeout esperando conexión MongoDB')), timeoutMs);

        if (mongoose.connection.readyState === 1) {
            clearTimeout(timeout);
            return resolve();
        }

        mongoose.connection.once('connected', () => { clearTimeout(timeout); resolve(); });
        mongoose.connection.once('error', (err) => { clearTimeout(timeout); reject(err); });
    });
}

// ──────────────────────────────────────────────
// LISTENERS DE AUTO-RECONEXIÓN
// ──────────────────────────────────────────────
mongoose.connection.on('disconnected', () => {
    console.warn('[AXray DB] ⚠️ Conexión a MongoDB perdida. Se reconectará en el próximo request.');
});

mongoose.connection.on('error', (err) => {
    console.error('[AXray DB] ❌ Error de conexión MongoDB:', err.message);
    // Forzar cierre para que el próximo request reconecte limpiamente
    try { mongoose.disconnect(); } catch (_) { /* ignorar */ }
});

// ──────────────────────────────────────────────
// SCHEMA: Diagnóstico AXray
// ──────────────────────────────────────────────
const DiagnosticoSchema = new mongoose.Schema({
    // Identificación
    diagnosticoId: { type: String, required: true, unique: true, index: true },
    userId:        { type: String, required: true, index: true },   // Firebase UID
    userEmail:     { type: String, required: false },

    // Input del usuario
    url:         { type: String, default: null },
    descripcion: { type: String, required: true },
    industria:   { type: String, required: true },
    region:      { type: String, required: true },
    nombreEmpresa: { type: String, default: null },
    presenciaMercado: { type: String, default: null },

    // Estado del proceso
    status: {
        type: String,
        enum: ['processing', 'completed', 'error'],
        default: 'processing',
        index: true
    },
    progreso:     { type: Number, default: 0, min: 0, max: 100 },
    detalleEstado: { type: String, default: 'Iniciando diagnóstico...' },

    // Datos intermedios del pipeline
    datosWeb:     { type: mongoose.Schema.Types.Mixed, default: null },   // scraper.js output
    datosRedes:   { type: mongoose.Schema.Types.Mixed, default: null },   // searcher.js output

    // Resultado final del diagnóstico (JSON de la IA)
    resultado: {
        businessScore: Number,
        metrics: mongoose.Schema.Types.Mixed,
        vulnerabilities: [mongoose.Schema.Types.Mixed],
        actionPlan: mongoose.Schema.Types.Mixed,
        recommendedTools: [mongoose.Schema.Types.Mixed],
        resumenEjecutivo: String,
        axboardSugestion: mongoose.Schema.Types.Mixed,
        fluxoSugestion: mongoose.Schema.Types.Mixed,
    },

    // Metadatos
    errorMsg:  { type: String, default: null },
    createdAt: { type: Date, default: Date.now, index: true },
    updatedAt: { type: Date, default: Date.now },
}, {
    timestamps: { createdAt: 'createdAt', updatedAt: 'updatedAt' }
});

// ──────────────────────────────────────────────
// SCHEMA: Perfil de Lead/Usuario
// ──────────────────────────────────────────────
const LeadSchema = new mongoose.Schema({
    userId:    { type: String, required: true, unique: true },  // Firebase UID
    email:     { type: String, required: true, unique: true },
    nombre:    { type: String, default: null },
    empresa:   { type: String, default: null },
    industria: { type: String, default: null },
    region:    { type: String, default: null },
    totalDiagnosticos: { type: Number, default: 0 },
    ultimoDiagnostico: { type: Date, default: null },
    createdAt: { type: Date, default: Date.now },
}, {
    timestamps: { createdAt: 'createdAt', updatedAt: 'updatedAt' }
});

// Exportar modelos
export const Diagnostico = mongoose.models.Diagnostico
    || mongoose.model('Diagnostico', DiagnosticoSchema);

export const Lead = mongoose.models.Lead
    || mongoose.model('Lead', LeadSchema);
