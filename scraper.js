/**
 * scraper.js — AXray Backend
 * Analiza el sitio web de la empresa: SEO, tracking, performance, estructura
 * Usa axios + cheerio (sin navegador headless — serverless-friendly)
 */

import axios   from 'axios';
import * as cheerio from 'cheerio';

/**
 * @param {string} url — URL del sitio web a analizar
 * @returns {object} datosWeb — Datos estructurados del análisis
 */
export async function analizarSitioWeb(url) {
    if (!url) return null;

    // Normalizar URL
    const urlFinal = url.startsWith('http') ? url : `https://${url}`;

    console.log(`[axray-scraper] Analizando: ${urlFinal}`);

    let html       = '';
    let statusCode = null;
    let tiempoRespuestaMs = null;
    let tieneSSL   = urlFinal.startsWith('https://');

    try {
        const inicio = Date.now();
        const res = await axios.get(urlFinal, {
            timeout: 15000,
            signal:  AbortSignal.timeout(15000),
            headers: {
                'User-Agent':      'Mozilla/5.0 (compatible; AXray-Audit/1.0; +https://apexconsilium.com/axray)',
                'Accept':          'text/html,application/xhtml+xml',
                'Accept-Language': 'es-MX,es;q=0.9,en;q=0.8',
            },
            maxRedirects: 5,
        });
        tiempoRespuestaMs = Date.now() - inicio;
        statusCode        = res.status;
        html              = res.data || '';
        // Si la respuesta final fue HTTPS, confirmar SSL
        if (res.request?.res?.responseUrl?.startsWith('https://')) tieneSSL = true;
    } catch (err) {
        console.error(`[axray-scraper] Error accediendo a ${urlFinal}:`, err.message);
        return {
            url:        urlFinal,
            accesible:  false,
            errorMsg:   err.message,
        };
    }

    const $ = cheerio.load(html);

    // ── SEO Básico ──
    const titulo           = $('title').first().text().trim() || null;
    const descripcionMeta  = $('meta[name="description"]').attr('content') || null;
    const h1               = $('h1').first().text().trim() || null;
    const canonicalTag     = $('link[rel="canonical"]').attr('href') || null;

    // ── Open Graph ──
    const ogTitle          = $('meta[property="og:title"]').attr('content') || null;
    const ogDescription    = $('meta[property="og:description"]').attr('content') || null;
    const ogImage          = $('meta[property="og:image"]').attr('content') || null;
    const tieneOpenGraph   = !!(ogTitle && ogDescription && ogImage);

    // ── Scripts de Tracking ──
    const scripts           = $('script').map((_, el) => $(el).attr('src') || $(el).html() || '').get().join(' ');
    const tieneGoogleAnalytics = /google-analytics\.com|googletagmanager\.com|gtag\(/.test(scripts);
    const tieneFacebookPixel   = /fbq\(|connect\.facebook\.net/.test(scripts);
    const tieneHotjar          = /hotjar\.com|hj\(/.test(scripts);
    const tieneIntercom        = /intercom\.com/.test(scripts);
    const tieneHubspot         = /hubspot\.com|hs-scripts/.test(scripts);

    // ── Formularios y CTAs ──
    const formulariosDetectados = $('form').length;
    const ctasDetectados        = $('a[href*="contacto"], a[href*="contact"], a[href*="whatsapp"], a[href*="calendly"], button[type="submit"]').length;

    // ── Imágenes sin ALT ──
    const totalImagenes  = $('img').length;
    const imagenesSinAlt = $('img:not([alt]), img[alt=""]').length;

    // ── Mobile Viewport ──
    const tieneViewport = !!$('meta[name="viewport"]').attr('content');

    // ── Favicon ──
    const tieneFavicon = !!($('link[rel="icon"]').attr('href') || $('link[rel="shortcut icon"]').attr('href'));

    // ── Robots / Indexación ──
    const robotsMeta       = $('meta[name="robots"]').attr('content') || '';
    const estaIndexado     = !robotsMeta.includes('noindex');

    // ── Estructura de headings ──
    const countH1 = $('h1').length;
    const countH2 = $('h2').length;
    const countH3 = $('h3').length;

    const resultado = {
        url:               urlFinal,
        accesible:         true,
        statusCode,
        tiempoRespuestaMs,
        tieneSSL,

        // SEO
        titulo,
        descripcionMeta,
        h1,
        canonicalTag,
        estaIndexado,
        countH1, countH2, countH3,

        // OG
        tieneOpenGraph,
        ogTitle, ogDescription, ogImage,

        // Tracking
        tieneGoogleAnalytics,
        tieneFacebookPixel,
        tieneHotjar,
        tieneIntercom,
        tieneHubspot,

        // Conversión
        formulariosDetectados,
        ctasDetectados,

        // Técnico
        tieneViewport,
        tieneFavicon,
        totalImagenes,
        imagenesSinAlt,
        performanceFlag: tiempoRespuestaMs > 3000 ? 'LENTA' : tiempoRespuestaMs > 1500 ? 'MEDIA' : 'RAPIDA',
    };

    console.log(`[axray-scraper] ✅ Análisis completado — ${tiempoRespuestaMs}ms | H1: "${h1?.slice(0, 50)}"`);
    return resultado;
}
