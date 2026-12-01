/**
 * searcher.js — AXray Backend
 * Rastrea presencia en redes sociales y menciones de marca
 * Usa Brave Search API (BSA key ya en .env)
 */

import axios from 'axios';
import dotenv from 'dotenv';
dotenv.config();

const BRAVE_API_KEY = process.env.BRAVE_SEARCH_API_KEY;
const BRAVE_URL     = 'https://api.search.brave.com/res/v1/web/search';

/**
 * Hace una búsqueda en Brave Search y devuelve los primeros resultados
 */
async function buscarBrave(query, count = 5) {
    if (!BRAVE_API_KEY) {
        console.warn('[axray-searcher] BRAVE_SEARCH_API_KEY no configurada. Saltando búsqueda.');
        return [];
    }
    try {
        const res = await axios.get(BRAVE_URL, {
            headers: {
                'Accept':               'application/json',
                'Accept-Encoding':      'gzip',
                'X-Subscription-Token': BRAVE_API_KEY,
            },
            params: { q: query, count, safesearch: 'off', search_lang: 'es' },
            timeout: 10000,
            signal:  AbortSignal.timeout(10000),
        });
        return res.data?.web?.results || [];
    } catch (err) {
        console.error(`[axray-searcher] Error en búsqueda "${query}":`, err.message);
        return [];
    }
}

/**
 * Detecta si un resultado apunta a una red social específica
 */
function detectarRed(url, red) {
    const map = {
        linkedin:  ['linkedin.com/company', 'linkedin.com/in'],
        facebook:  ['facebook.com', 'fb.com'],
        instagram: ['instagram.com'],
        youtube:   ['youtube.com/channel', 'youtube.com/@'],
        tiktok:    ['tiktok.com/@'],
        twitter:   ['twitter.com', 'x.com'],
    };
    return (map[red] || []).some(pattern => url?.includes(pattern));
}

/**
 * @param {string} nombreEmpresa — Nombre de la empresa o marca a rastrear
 * @param {string} [url]         — URL del sitio (para refinar búsquedas)
 * @param {string} [industria]   — Industria (para contextualizar)
 * @returns {object} datosRedes
 */
export async function rastrearPresenciaOnline(nombreEmpresa, url = '', industria = '') {
    if (!nombreEmpresa) return null;

    console.log(`[axray-searcher] Rastreando presencia online de: "${nombreEmpresa}"`);

    // Extraer dominio si hay URL
    let dominio = '';
    try {
        if (url) dominio = new URL(url.startsWith('http') ? url : `https://${url}`).hostname;
    } catch (_) {}

    const queryBase    = `"${nombreEmpresa}"`;
    const queryLinkedIn = `${queryBase} site:linkedin.com`;
    const queryFacebook = `${queryBase} site:facebook.com`;
    const queryIG       = `${queryBase} site:instagram.com`;
    const queryReputacion = `${queryBase} ${industria} opiniones reseñas`;

    // Búsquedas en paralelo (hasta 4 simultáneas para no saturar la API)
    const [resLinkedIn, resFacebook, resIG, resReputacion] = await Promise.all([
        buscarBrave(queryLinkedIn, 3),
        buscarBrave(queryFacebook, 3),
        buscarBrave(queryIG, 3),
        buscarBrave(queryReputacion, 5),
    ]);

    // ── Extraer perfiles encontrados ──
    const linkedin  = resLinkedIn.find(r  => detectarRed(r.url, 'linkedin'))?.url  || null;
    const facebook  = resFacebook.find(r  => detectarRed(r.url, 'facebook'))?.url  || null;
    const instagram = resIG.find(r        => detectarRed(r.url, 'instagram'))?.url || null;

    // ── Analizar menciones ──
    const menciones    = resReputacion.filter(r => !detectarRed(r.url, 'linkedin') && !detectarRed(r.url, 'facebook'));
    const totalMenciones = menciones.length;

    // ── Resumen de reputación ──
    const snippets = menciones.slice(0, 3).map(r => r.description || r.title || '').filter(Boolean);
    const resumen  = snippets.length > 0
        ? snippets.join(' | ')
        : `No se encontraron menciones relevantes para "${nombreEmpresa}" en la web.`;

    const resultado = {
        nombreEmpresa,
        linkedin,
        facebook,
        instagram,
        totalMenciones,
        menciones: resumen,
        redesActivas: [
            linkedin  ? 'LinkedIn'  : null,
            facebook  ? 'Facebook'  : null,
            instagram ? 'Instagram' : null,
        ].filter(Boolean),
        ausentesEn: [
            !linkedin  ? 'LinkedIn'  : null,
            !facebook  ? 'Facebook'  : null,
            !instagram ? 'Instagram' : null,
        ].filter(Boolean),
    };

    console.log(`[axray-searcher] ✅ Redes activas: ${resultado.redesActivas.join(', ') || 'Ninguna detectada'}`);
    return resultado;
}
