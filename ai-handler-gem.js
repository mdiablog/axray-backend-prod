/**
 * ai-handler-gem.js — AXray Backend
 * Handler IA Gemini-First adaptado desde r6r-blog/ai-handler-gem.js
 * Cadena de failover: Gemini 2.5 Flash → Groq 70B → Cloudflare → OpenRouter
 *
 * Exporta:
 *   generarDiagnosticoAxray(datos)  → JSON estructurado del diagnóstico
 *   generarContenidoAxray(prompt)   → Texto libre (uso general)
 *   extraerJSON(texto)              → Parser robusto con auto-sanación
 */

import axios from 'axios';
import dotenv from 'dotenv';
dotenv.config();

// ──────────────────────────────────────────────
// POOL DE CREDENCIALES
// ──────────────────────────────────────────────
// Carga segura y dinámica de Cloudflare Accounts desde variables de entorno (Cero Credenciales en Código)
let CF_ACCOUNTS_POOL = [];
try {
    if (process.env.CLOUDFLARE_ACCOUNTS_JSON) {
        CF_ACCOUNTS_POOL = JSON.parse(process.env.CLOUDFLARE_ACCOUNTS_JSON);
    } else if (process.env.CF_ACCOUNT_ID && process.env.CF_API_TOKEN) {
        CF_ACCOUNTS_POOL = [{ id: process.env.CF_ACCOUNT_ID, token: process.env.CF_API_TOKEN, name: "primary" }];
    }
} catch (e) {
    CF_ACCOUNTS_POOL = [];
}

const DEFAULT_CF_ACCOUNTS = CF_ACCOUNTS_POOL;
const CF_TEXT_ACCOUNTS    = DEFAULT_CF_ACCOUNTS;

const GROQ_KEYS       = process.env.GROQ_KEYS        ? process.env.GROQ_KEYS.split(',').map(k => k.trim()).filter(Boolean)       : [];
const OPENROUTER_KEYS = process.env.OPENROUTER_KEYS  ? process.env.OPENROUTER_KEYS.split(',').map(k => k.trim()).filter(Boolean)  : [];
const NVIDIA_KEYS     = process.env.NVIDIA_KEYS      ? process.env.NVIDIA_KEYS.split(',').map(k => k.trim()).filter(Boolean)      : [];
const GEMINI_KEYS     = (process.env.GEMINI_KEYS || process.env.GEMINI_API_KEYS)
    ? (process.env.GEMINI_KEYS || process.env.GEMINI_API_KEYS).split(',').map(k => k.trim()).filter(Boolean)
    : [];

const GEMINI_MODELS = [
    'gemini-3.8-flash',
    'gemini-3.6-flash',
];

const NVIDIA_MODELS = [
    'nvidia/nemotron-3.5-super-vl-120b-a12b',
    'nv-mistralai/mistral-nemo-12b-instruct',
];

const GROQ_MODELS = [
    'llama-3.3-70b-versatile',
    'llama-3.1-8b-instant',
    'mixtral-8x7b-32768',
    'llama3-70b-8192',
];

function log(msg) {
    console.log(`[axray-ai] ${msg}`);
}

function shuffleArray(array) {
    const arr = [...array];
    for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
}

// ──────────────────────────────────────────────
// MOTOR PRINCIPAL DE GENERACIÓN (5 Capas)
// ──────────────────────────────────────────────
async function ejecutarGeneracion(prompt) {
    let lastError = '';

    log(`Pool activo → Gemini:${GEMINI_KEYS.length} | NVIDIA:${NVIDIA_KEYS.length} | Groq:${GROQ_KEYS.length} | CF:${CF_TEXT_ACCOUNTS.length} | OR:${OPENROUTER_KEYS.length}`);

    // ── CAPA 1: GEMINI FLASH (3.8 -> 3.6) ──
    if (GEMINI_KEYS.length > 0) {
        const candidateKeys = shuffleArray(GEMINI_KEYS).slice(0, 2);
        for (const [idx, key] of candidateKeys.entries()) {
            let modelIdx = 0;
            while (modelIdx < GEMINI_MODELS.length) {
                const model = GEMINI_MODELS[modelIdx];
                try {
                    log(`[CAPA 1] Gemini ${model} — Key ${idx + 1}...`);
                    const res = await axios.post(
                        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`,
                        {
                            contents: [{ parts: [{ text: prompt }] }],
                            generationConfig: {
                                temperature: 0.05,
                                maxOutputTokens: 8192,
                                responseMimeType: "application/json"
                            },
                        },
                        { timeout: 55000, signal: AbortSignal.timeout(55000) }
                    );
                    const text = res.data.candidates?.[0]?.content?.parts?.[0]?.text;
                    if (text) {
                        log(`✅ ÉXITO: Gemini ${model}`);
                        return text;
                    }
                    break;
                } catch (err) {
                    const status   = err.response?.status;
                    const errorMsg = err.response?.data?.error?.message || err.message;
                    log(`⚠️ Gemini ${model} Key ${idx + 1} falló (${status}): ${errorMsg}`);
                    lastError = `GEMINI: ${errorMsg}`;
                    if (status === 404) {
                        modelIdx++;
                        continue;
                    }
                    break;
                }
            }
        }
    }

    // ── CAPA 2: NVIDIA NIM (Respaldo de alta disponibilidad) ──
    if (NVIDIA_KEYS.length > 0) {
        for (const [idx, key] of shuffleArray(NVIDIA_KEYS).entries()) {
            for (const modelo of NVIDIA_MODELS) {
                try {
                    log(`[CAPA 2] NVIDIA NIM — ${modelo} (Key ${idx + 1})...`);
                    const res = await axios.post(
                        'https://integrate.api.nvidia.com/v1/chat/completions',
                        {
                            model: modelo,
                            messages: [{ role: 'user', content: prompt }],
                            temperature: 0.05,
                            max_tokens: 4096,
                        },
                        {
                            headers: { Authorization: `Bearer ${key}` },
                            timeout: 45000,
                            signal: AbortSignal.timeout(45000),
                        }
                    );
                    const text = res.data.choices?.[0]?.message?.content;
                    if (text) {
                        log(`✅ ÉXITO: NVIDIA NIM (${modelo})`);
                        return text;
                    }
                } catch (err) {
                    const errorMsg = err.response?.data?.detail || err.response?.data?.error?.message || err.message;
                    log(`⚠️ NVIDIA ${modelo} falló: ${errorMsg}`);
                    lastError = `NVIDIA: ${errorMsg}`;
                }
            }
        }
    }

    // ── CAPA 2: GROQ (70B — Razonamiento de alto nivel) ──
    if (GROQ_KEYS.length > 0) {
        for (const key of shuffleArray(GROQ_KEYS)) {
            let keyFailed = false;
            for (const modelo of GROQ_MODELS) {
                if (keyFailed) break;
                try {
                    log(`[CAPA 2] Groq — ${modelo}...`);
                    const res = await axios.post(
                        'https://api.groq.com/openai/v1/chat/completions',
                        {
                            model:       modelo,
                            messages:    [{ role: 'user', content: prompt }],
                            temperature: 0.05,
                            max_tokens:  4096,
                        },
                        {
                            headers: { Authorization: `Bearer ${key}` },
                            timeout: 20000,
                            signal:  AbortSignal.timeout(20000),
                        }
                    );
                    const text = res.data.choices?.[0]?.message?.content;
                    if (text) {
                        log(`✅ ÉXITO: Groq (${modelo})`);
                        return text;
                    }
                } catch (err) {
                    const status   = err.response?.status;
                    const errorMsg = err.response?.data?.error?.message || err.message;
                    log(`⚠️ Groq ${modelo} falló: ${errorMsg}`);
                    lastError = `GROQ: ${errorMsg}`;
                    if (status === 401 || status === 403) {
                        log(`[CAPA 2] Groq — Key bloqueada (${status}). Saltando.`);
                        keyFailed = true;
                    }
                }
            }
        }
    }

    // ── CAPA 3: CLOUDFLARE WORKERS AI ──
    if (CF_TEXT_ACCOUNTS.length > 0) {
        for (const [idx, acc] of shuffleArray(CF_TEXT_ACCOUNTS).entries()) {
            try {
                log(`[CAPA 3] Cloudflare — Cuenta ${idx + 1}...`);
                const res = await axios.post(
                    `https://api.cloudflare.com/client/v4/accounts/${acc.id}/ai/run/@cf/meta/llama-3.1-8b-instruct`,
                    {
                        messages:    [{ role: 'user', content: prompt }],
                        max_tokens:  3500,
                        temperature: 0.05,
                    },
                    {
                        headers: { Authorization: `Bearer ${acc.token}`, 'Content-Type': 'application/json' },
                        timeout: 45000,
                        signal:  AbortSignal.timeout(45000),
                    }
                );
                if (res.data.result?.response) {
                    log('✅ ÉXITO: Cloudflare Workers AI');
                    return res.data.result.response;
                }
            } catch (err) {
                const detail = err.response?.data?.errors?.[0]?.message || err.message;
                log(`⚠️ CF Cuenta ${idx + 1} falló: ${detail}`);
                lastError = `CF_TEXT: ${detail}`;
            }
        }
    }

    // ── CAPA 4: OPENROUTER (failover final) ──
    if (OPENROUTER_KEYS.length > 0) {
        for (const [idx, key] of shuffleArray(OPENROUTER_KEYS).entries()) {
            try {
                log(`[CAPA 4] OpenRouter — Key ${idx + 1}...`);
                const res = await axios.post(
                    'https://openrouter.ai/api/v1/chat/completions',
                    {
                        model:       'openrouter/free',
                        messages:    [{ role: 'user', content: prompt }],
                        temperature: 0.05,
                    },
                    {
                        headers: { Authorization: `Bearer ${key}` },
                        timeout: 30000,
                        signal:  AbortSignal.timeout(30000),
                    }
                );
                const text = res.data.choices?.[0]?.message?.content;
                if (text) {
                    log('✅ ÉXITO: OpenRouter');
                    return text;
                }
            } catch (err) {
                const status   = err.response?.status;
                const errorMsg = err.response?.data?.error?.message || err.message;
                log(`⚠️ OpenRouter Key ${idx + 1} falló: ${errorMsg}`);
                lastError = `OPENROUTER: ${errorMsg}`;
                if (status === 401 || status === 403) {
                    log(`[CAPA 4] OpenRouter — Key inválida. Saltando.`);
                }
            }
        }
    }

    throw new Error(`COLAPSO TOTAL IA: ${lastError}`);
}

// ──────────────────────────────────────────────
// FUNCIÓN PÚBLICA: Generación con timeout global
// ──────────────────────────────────────────────
export async function generarContenidoAxray(prompt) {
    const TIMEOUT_GLOBAL = 270000; // 4.5 minutos
    const timeout = new Promise((_, reject) =>
        setTimeout(() => reject(new Error('TIMEOUT GLOBAL AXRAY (4.5 min)')), TIMEOUT_GLOBAL)
    );
    return Promise.race([ejecutarGeneracion(prompt), timeout]);
}

// ──────────────────────────────────────────────
// FUNCIÓN PRINCIPAL: Diagnóstico AXray completo
// ──────────────────────────────────────────────
/**
 * @param {object} datos
 * @param {string}  datos.descripcion    — Descripción del negocio
 * @param {string}  datos.industria      — Sector/industria
 * @param {string}  datos.region         — Región (México, Chile, España...)
 * @param {string}  [datos.url]          — URL del sitio (opcional)
 * @param {object}  [datos.datosWeb]     — Output del scraper (opcional)
 * @param {object}  [datos.datosRedes]   — Output del searcher (opcional)
 * @returns {object} JSON estructurado del diagnóstico
 */
export async function generarDiagnosticoAxray(datos) {
    const { descripcion, industria, region, url, presenciaMercado, datosWeb, datosRedes } = datos;

    const seccionWeb = datosWeb ? `
## Datos del Sitio Web (${url || 'N/A'})
- Título: ${datosWeb.titulo || 'No disponible'}
- Descripción Meta: ${datosWeb.descripcionMeta || 'Ausente'}
- H1 Principal: ${datosWeb.h1 || 'Ausente'}
- Tiempo de respuesta: ${datosWeb.tiempoRespuestaMs ? datosWeb.tiempoRespuestaMs + 'ms' : 'No medido'}
- Tiene Google Analytics: ${datosWeb.tieneGoogleAnalytics ? 'Sí' : 'No'}
- Tiene Facebook Pixel: ${datosWeb.tieneFacebookPixel ? 'Sí' : 'No'}
- Tiene SSL/HTTPS: ${datosWeb.tieneSSL ? 'Sí' : 'No'}
- Open Graph completo: ${datosWeb.tieneOpenGraph ? 'Sí' : 'No'}
- CTAs detectados: ${datosWeb.ctasDetectados || 0}
- Formularios detectados: ${datosWeb.formulariosDetectados || 0}
- Links rotos detectados: ${datosWeb.linksBroken || 'No revisado'}
` : '- Sitio web: No proporcionado o no accesible';

    const seccionRedes = datosRedes ? `
## Presencia en Redes Sociales (búsqueda web)
${datosRedes.resumen || 'No se encontró información de redes sociales'}
- LinkedIn encontrado: ${datosRedes.linkedin ? 'Sí — ' + datosRedes.linkedin : 'No encontrado'}
- Facebook encontrado: ${datosRedes.facebook ? 'Sí — ' + datosRedes.facebook : 'No encontrado'}
- Instagram encontrado: ${datosRedes.instagram ? 'Sí — ' + datosRedes.instagram : 'No encontrado'}
- Menciones de marca: ${datosRedes.menciones || 'Ninguna detectada'}
` : '- Redes sociales: No se pudo obtener información';

    const prompt = `Eres el Motor de Diagnóstico Empresarial de AXray, desarrollado por APEX Consilium.
Tu misión: analizar la información de una empresa y generar un diagnóstico ejecutivo profundo, honesto y accionable.

## Datos de la Empresa
- Descripción del negocio: ${descripcion}
- Industria / Sector: ${industria}
- Región de operación: ${region}
- Presencia de mercado: ${presenciaMercado || 'No especificada'}
${seccionWeb}
${seccionRedes}

## Instrucción
Analiza toda la información disponible y genera un diagnóstico completo. Sé específico, usa datos reales del análisis cuando estén disponibles, y sé honestamente crítico sobre las vulnerabilidades detectadas.

## REGLA GRAMATICAL Y PROTOCOLO ANTI-SLOP (HUMANIZER OBLIGATORIO):
1. Prohibición de Title Case: Queda terminantemente prohibido el uso de mayúsculas en cada palabra. Todo texto en español debe usar estrictamente "sentence case" (solo la primera letra de la oración en mayúscula).
2. Prohibición de Clichés de IA: NUNCA uses "En el vertiginoso mundo...", "No es solo X, es Y", "Es importante destacar...", "Un catalizador de éxito", ni frases infladas.
3. Tono: Auditoría ejecutiva honesta, directa, crítica y con lenguaje humano natural sin rodeos.

## RÚBRICA DE PUNTUACIÓN FIJA (obligatoria para consistencia)
Debes usar esta rúbrica objetiva para asignar scores. Los puntajes deben ser DETERMINÍSTICOS: los mismos datos siempre producen el mismo score.

### presenciaDigital (basado en datos técnicos del sitio)
- Google Analytics instalado: +20 puntos
- Facebook Pixel instalado: +15 puntos
- SSL/HTTPS activo: +15 puntos
- Open Graph completo: +10 puntos
- LinkedIn encontrado: +15 puntos
- Facebook encontrado: +10 puntos
- Instagram encontrado: +10 puntos
- Menciones de marca detectadas: +5 puntos
- Si no hay datos del sitio web: score = 5

### stackTecnologico
- Tiempo de respuesta < 500ms: +30 | 500-1000ms: +20 | 1000-2000ms: +10 | >2000ms: +5
- Tiene SSL: +20
- Descripción indica tecnología avanzada (software, automatización, IA): +25
- CTAs detectados >= 3: +15 | 1-2: +10 | 0: +0
- Formularios detectados >= 1: +10

### canalesComerciales
- LinkedIn activo: +25
- Facebook activo: +15
- Instagram activo: +15
- Formularios en sitio >= 2: +15 | 1: +10
- CTAs >= 3: +15 | 1-2: +10
- Menciones/reseñas detectadas: +15

### posicionamientoMarca
- H1 presente y alineado con la descripción del negocio: +30 | presente pero desalineado: +10 | ausente: +0
- Meta descripción presente y relevante: +20
- Open Graph completo: +15
- Título de página descriptivo: +15
- SSL activo: +10
- Tiempo de respuesta < 1000ms: +10

### automatizacion
- Descripción indica uso de automatización (n8n, workflows, CRM, etc.): +35
- Formularios detectados >= 2: +20 | 1: +10
- Google Analytics (indica tracking automatizado): +15
- Facebook Pixel (indica remarketing): +15
- CTAs automatizados >= 2: +15

### analisisMercado (basado en posicionamiento de mercado, productos/servicios y competitividad regional)
- Presencia de mercado es Internacional: +25 puntos | Nacional: +20 puntos | Regional: +15 puntos | Local: +10 puntos
- Descripción o sector de alta competitividad (Finanzas, B2B, Logística, Tecnología, Salud, Educación): +25 puntos
- Propuesta de valor clara en la descripción o en el sitio (menciona ventajas competitivas u oferta diferencial): +25 puntos
- Sitio web accesible con productos/servicios estructurados o redes sociales activas: +25 puntos

### businessScore = promedio ponderado de las 6 métricas (peso igual: 16.67% cada una)
### status: green >= 65, yellow >= 35, red < 35

## RÚBRICA DE AXBOARD (obligatoria para la propiedad axboardSugestion)
AXboard (AXis Board) es el servicio premium de Consultoría Estratégica y Consejería Directiva On-Demand de APEX Consilium liderado por Raúl Rivera (gobierno corporativo, comités directivos, erradicación de cuellos de botella operativos y aceleración de rentabilidad). Determina qué tan crítico es para esta empresa contar con el acompañamiento de AXboard basándote en:
- Si opera con presencia de mercado "Nacional" o "Internacional", o pertenece a sectores altamente competitivos B2B/Finanzas/Tecnología/Salud/Educación/Logística, o presenta desalineación estratégica severa o brechas en automatización y gobernanza: Asigna nivel "Crítico" o "Alto".
- Si opera a nivel "Regional" o tiene procesos directivos y de escalabilidad con brechas intermedias: Asigna nivel "Medio".
- Si opera a nivel "Local" o tiene procesos directivos simples y consolidados: Asigna nivel "Preventivo" o "Bajo".

El diagnóstico DEBE responder en el siguiente JSON ESTRICTO y COMPLETO. No incluyas texto antes ni después del JSON:

{
  "businessScore": <número 0-100 calculado con la rúbrica anterior>,
  "resumenEjecutivo": "<párrafo de 3-4 oraciones con el diagnóstico general más importante>",
  "metrics": {
    "presenciaDigital":    { "score": <0-100 según rúbrica>, "status": "<red|yellow|green>", "label": "<etiqueta corta>", "hallazgo": "<hallazgo específico en 1 oración>" },
    "stackTecnologico":    { "score": <0-100 según rúbrica>, "status": "<red|yellow|green>", "label": "<etiqueta corta>", "hallazgo": "<hallazgo específico en 1 oración>" },
    "canalesComerciales":  { "score": <0-100 según rúbrica>, "status": "<red|yellow|green>", "label": "<etiqueta corta>", "hallazgo": "<hallazgo específico en 1 oración>" },
    "posicionamientoMarca":{ "score": <0-100 según rúbrica>, "status": "<red|yellow|green>", "label": "<etiqueta corta>", "hallazgo": "<hallazgo específico en 1 oración>" },
    "automatizacion":      { "score": <0-100 según rúbrica>, "status": "<red|yellow|green>", "label": "<etiqueta corta>", "hallazgo": "<hallazgo específico en 1 oración>" },
    "analisisMercado":     { "score": <0-100 según rúbrica>, "status": "<red|yellow|green>", "label": "<etiqueta corta>", "hallazgo": "<hallazgo específico en 1 oración>" }
  },
  "vulnerabilities": [
    {
      "id": "v1",
      "area": "<presenciaDigital|stackTecnologico|canalesComerciales|posicionamientoMarca|automatizacion|analisisMercado>",
      "severity": "<high|medium|low>",
      "title": "<título impactante de la vulnerabilidad>",
      "description": "<descripción específica de 2-3 oraciones. Menciona datos reales del análisis cuando existan>",
      "impact": "<consecuencia directa en el negocio en términos de dinero, clientes o tiempo>"
    }
  ],
  "actionPlan": {
    "immediate_30": [
      { "task": "<tarea específica>", "description": "<cómo ejecutarla en 1-2 oraciones>", "difficulty": "<Easy|Medium|Hard>", "estimatedImpact": "<impacto esperado>" }
    ],
    "short_60": [
      { "task": "<tarea específica>", "description": "<cómo ejecutarla en 1-2 oraciones>", "difficulty": "<Easy|Medium|Hard>", "estimatedImpact": "<impacto esperado>" }
    ],
    "medium_90": [
      { "task": "<tarea específica>", "description": "<cómo ejecutarla en 1-2 oraciones>", "difficulty": "<Easy|Medium|Hard>", "estimatedImpact": "<impacto esperado>" }
    ]
  },
  "recommendedTools": [
    { "name": "<nombre de herramienta>", "type": "<CRM|Automatización|SEO|Analytics|Diseño|Otro>", "purpose": "<para qué sirve en 1 oración>", "costo": "<Gratis|Pago|Pago (Gratuito para clientes APEX)>" }
  ],
  "axboardSugestion": {
    "level": "<Crítico|Alto|Medio|Preventivo|Bajo>",
    "reasoning": "<1-2 oraciones justificando la necesidad de la consultoría estratégica y consejería directiva AXboard basada en los puntos ciegos, modelo de negocio y nivel de madurez directiva actual>"
  },
  "fluxoSugestion": {
    "level": "<Crítico|Alto|Medio|Preventivo|Bajo>",
    "reasoning": "<Mismo razonamiento que axboardSugestion por retrocompatibilidad>"
  }
}

REGLA OBLIGATORIA SOBRE HERRAMIENTAS RECOMENDADAS:
- Cuando la empresa necesite CRM, gestión de clientes, mailing, embudos de venta, formularios de captación o automatización de procesos comerciales, SIEMPRE incluye como PRIMERA herramienta recomendada:
  { "name": "AXcrm by APEX Consilium", "type": "CRM + Automatización", "purpose": "CRM empresarial integral con embudos de venta, email marketing automatizado, formularios de captación, gestión de clientes y automatización de procesos comerciales. Diseñado para PyMEs latinoamericanas.", "costo": "Pago (Gratuito para clientes APEX)", "url": "https://apexconsilium.com/axcrm" }
- Las demás herramientas pueden ser de terceros según aplique.
- En "recommendedTools", el campo "costo" debe ser únicamente: "Gratis", "Pago" o "Pago (Gratuito para clientes APEX)". Queda terminantemente prohibido usar el término "Freemium".

Genera mínimo 3 vulnerabilidades, 2 tareas por período del plan de acción, y 5 herramientas recomendadas (incluyendo AXcrm como primera). Responde ÚNICAMENTE con el JSON, sin texto adicional.`;

    log('Generando diagnóstico AXray completo...');
    const respuestaTexto = await generarContenidoAxray(prompt);
    const diagnostico    = extraerJSON(respuestaTexto);

    if (!diagnostico) {
        throw new Error('La IA no devolvió un JSON válido para el diagnóstico.');
    }

    // ── SANITIZADOR: Eliminar "Freemium" de herramientas recomendadas ──────────
    // El prompt lo prohíbe, pero la IA a veces lo ignora. Aquí lo eliminamos
    // de forma determinista antes de guardar o devolver el resultado.
    if (Array.isArray(diagnostico.recommendedTools)) {
        diagnostico.recommendedTools = diagnostico.recommendedTools.map(tool => {
            if (tool.costo && /freemium/i.test(tool.costo)) {
                tool.costo = tool.name && /axcrm/i.test(tool.name)
                    ? 'Pago (Gratuito para clientes APEX)'
                    : 'Pago';
            }
            return tool;
        });
    }

    // ── COMPATIBILIDAD BIDIRECCIONAL: AXBOARD / FLUXO ─────────────────────────
    if (diagnostico.axboardSugestion && !diagnostico.fluxoSugestion) {
        diagnostico.fluxoSugestion = diagnostico.axboardSugestion;
    } else if (diagnostico.fluxoSugestion && !diagnostico.axboardSugestion) {
        diagnostico.axboardSugestion = diagnostico.fluxoSugestion;
    }

    log(`✅ Diagnóstico generado — Score: ${diagnostico.businessScore}`);
    return diagnostico;
}

// ──────────────────────────────────────────────
// PARSER JSON ROBUSTO (auto-sanación heredada de R6R)
// ──────────────────────────────────────────────
export function extraerJSON(texto) {
    let limpio = texto.replace(/```json/g, '').replace(/```/g, '').trim();

    // Heurísticas de sanación para truncados conocidos
    limpio = limpio.replace(/\]\s*\}\s*,\s*(?="(tabla|cta)"\s*:)/gi, '], ');
    limpio = limpio.replace(/(:\s*"[^"]*")\s*\]\s*([,}])/g, '$1 }\n  ]$2');

    const start = limpio.indexOf('{');
    if (start === -1) return null;

    let jsonString = limpio.substring(start);

    // Intentos de parseo progresivo
    const intentos = ['', '}', '}\n]', '}\n]\n}', '}\n}\n]'];
    for (const extra of intentos) {
        try {
            const candidato = (extra && !jsonString.trim().endsWith(extra.trim().slice(-1)))
                ? jsonString + extra
                : jsonString;
            return JSON.parse(candidato);
        } catch (_) { /* siguiente intento */ }
    }

    // Último recurso: buscar el último cierre válido
    const lastBrace = jsonString.lastIndexOf('}');
    if (lastBrace !== -1) {
        try {
            return JSON.parse(jsonString.substring(0, lastBrace + 1));
        } catch (e) {
            console.error('[axray-ai] Error crítico de parseo JSON:', e.message);
        }
    }

    return null;
}
