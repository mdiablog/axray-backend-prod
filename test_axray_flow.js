/**
 * test_axray_flow.js
 * Script de prueba de integración de extremo a extremo (E2E) para AXray Audit.
 * Simula el comportamiento del Frontend y el flujo de Firebase Web SDK.
 */

import axios from 'axios';

const FIREBASE_API_KEY = process.env.FIREBASE_WEB_API_KEY || "AIzaSy_YOUR_FIREBASE_API_KEY_HERE";
const BACKEND_URL = "http://localhost:3001";
const TEST_EMAIL = `test-lead-${Math.floor(Math.random() * 100000)}@apexconsilium.com`;
const TEST_PASSWORD = "password123";

console.log("\n========================================================");
console.log("⚡ INICIANDO TEST DE INTEGRACIÓN E2E DE AXRAY AUDIT ⚡");
console.log("========================================================\n");

async function runTest() {
    try {
        // --- 1. REGISTRO / LOGIN EN FIREBASE CLIENT-SIDE (REST API) ---
        console.log(`[Paso 1] Simulando autenticación con Mock Token (Bypass de Firebase Auth en desarrollo)...`);
        console.log(`Email simulado: ${TEST_EMAIL}`);
        
        const idToken = "mock-token-test-123";
        console.log("✅ Bypass de Firebase Auth activado para desarrollo local.");
        console.log(`JWT Token obtenido (simulado): ${idToken}\n`);

        // --- 2. INICIAR DIAGNÓSTICO EN EL BACKEND ---
        console.log("[Paso 2] Solicitando nuevo diagnóstico al backend (POST /api/diagnosticos)...");
        
        const payload = {
            nombreEmpresa: "Empresa de Prueba Antigravity",
            url: "https://apexconsilium.com",
            industria: "Technology",
            region: "México",
            descripcion: "Somos una consultora tecnológica enfocada en el desarrollo de software premium, automatización de procesos mediante n8n y blindaje fiscal digital de alta gama para corporaciones en América Latina."
        };

        const postRes = await axios.post(
            `${BACKEND_URL}/api/diagnosticos`,
            payload,
            {
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${idToken}`
                }
            }
        );

        const { diagnosticoId, message } = postRes.data;
        console.log(`✅ Diagnóstico aceptado por el backend!`);
        console.log(`ID del Diagnóstico: ${diagnosticoId}`);
        console.log(`Mensaje del Backend: "${message}"\n`);

        // --- 3. BUCLE DE SONDEO (POLLING) DE PROGRESO ---
        console.log("[Paso 3] Iniciando sondeo (polling) de progreso del escaneo...");
        console.log("Esperando que la IA y los scrapers procesen la información...\n");

        let completed = false;
        let attempts = 0;
        const maxAttempts = 90; // Máximo 3 minutos (90 * 2s)

        while (!completed && attempts < maxAttempts) {
            attempts++;
            
            const getRes = await axios.get(
                `${BACKEND_URL}/api/diagnosticos/${diagnosticoId}`,
                {
                    headers: {
                        'Authorization': `Bearer ${idToken}`
                    }
                }
            );

            const { status, progreso, detalleEstado, resultado, errorMsg } = getRes.data;

            console.log(`[Intento ${attempts}] Progreso: ${progreso}% | Estado: "${detalleEstado}"`);

            if (status === 'completed') {
                completed = true;
                console.log("\n========================================================");
                console.log("🎉 ¡DIAGNÓSTICO COMPLETADO EXITOSAMENTE POR LA IA! 🎉");
                console.log("========================================================\n");
                
                // --- 4. RENDERIZAR RESULTADO EN CONSOLA ---
                console.log("📈 --- RESUMEN EJECUTIVO ---");
                console.log(resultado.resumenEjecutivo);
                console.log(`\nPUNTAJE DE SALUD GLOBAL: ${resultado.businessScore}/100\n`);

                console.log("🚦 --- SEMÁFORO DE SALUD POR DIMENSIÓN ---");
                Object.entries(resultado.metrics).forEach(([key, val]) => {
                    const statusColor = val.status === 'green' ? '🟢' : (val.status === 'yellow' ? '🟡' : '🔴');
                    console.log(`${statusColor} [${key.toUpperCase()}] ${val.label} - Score: ${val.score}/100`);
                    console.log(`   Hallazgo: "${val.hallazgo}"`);
                });

                console.log("\n⚠️ --- VULNERABILIDADES DETECTADAS ---");
                resultado.vulnerabilities.forEach((v, i) => {
                    console.log(`${i+1}. [${v.severity.toUpperCase()}] ${v.title}`);
                    console.log(`   Área: ${v.area}`);
                    console.log(`   Descripción: "${v.description}"`);
                    console.log(`   Impacto: "${v.impact}"`);
                });

                console.log("\n📅 --- PLAN DE ACCIÓN A 90 DÍAS ---");
                console.log("Immediate (1-30 días):");
                resultado.actionPlan.immediate_30.forEach(t => console.log(`  - [ ] ${t.task} (${t.difficulty}) -> Retorno: ${t.estimatedImpact}`));
                console.log("Short Term (31-60 días):");
                resultado.actionPlan.short_60.forEach(t => console.log(`  - [ ] ${t.task} (${t.difficulty}) -> Retorno: ${t.estimatedImpact}`));
                console.log("Medium Term (61-90 días):");
                resultado.actionPlan.medium_90.forEach(t => console.log(`  - [ ] ${t.task} (${t.difficulty}) -> Retorno: ${t.estimatedImpact}`));

                console.log("\n🛠️ --- HERRAMIENTAS RECOMENDADAS ---");
                resultado.recommendedTools.forEach(t => {
                    console.log(`  * ${t.name} (${t.type}) - Costo: ${t.costo} | "${t.purpose}"`);
                });
                console.log("\n========================================================");
                console.log("✅ TEST FINALIZADO CON ÉXITO ABSOLUTO.");
                console.log("========================================================\n");
                break;
            } else if (status === 'error') {
                console.error(`\n❌ ERROR EN EL PIPELINE: ${errorMsg}`);
                break;
            }

            // Esperar 2 segundos antes del siguiente intento
            await new Promise(resolve => setTimeout(resolve, 2000));
        }

        if (!completed) {
            console.log("\n⚠️ El test superó el tiempo máximo de espera o falló.");
        }

    } catch (err) {
        console.error("\n❌ ERROR DURANTE LA EJECUCIÓN DEL TEST:");
        if (err.response) {
            console.error(`Status: ${err.response.status}`);
            console.error(err.response.data);
        } else {
            console.error(err.message);
        }
        console.log("\n========================================================");
        console.log("❌ TEST INTERRUMPIDO POR ERROR.");
        console.log("========================================================\n");
    }
}

runTest();
