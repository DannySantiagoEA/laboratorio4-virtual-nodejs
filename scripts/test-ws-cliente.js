/**
 * Script de verificacion de la Tarea #31 (HU-06):
 *   - Modo automatizado (por defecto): npm run test:ws-client
 *       1. Verifica entrega HTTP de js/cliente-canal.js (200 OK).
 *       2. Monta un WebSocketServer temporal sobre :3001 usando repositorioWebDB.js.
 *       3. Valida suscripcion inicial + streaming incremental en vivo (analogico 0 y digital 0).
 *   - Modo interactivo navegador: npm run test:ws-client -- --manual
 *       Deja activo http://localhost:3001/ para probar en vivo en Chrome/Edge:
 *         http://localhost:3001/plantilla-base.html?tipo=analogico&canal=0
 *         http://localhost:3001/plantilla-base.html?tipo=digital&canal=0
 */

const assert = require('assert');
const http = require('http');
const path = require('path');
const {WebSocket, WebSocketServer} = require('ws');
const {query, probarConexion, cerrarPool} = require('../config/db');
const {crearServidorHttp} = require('../bridge-db-web/servidorHttp');
const {obtenerSerieCanal} = require('../bridge-db-web/repositorioWebDB');
const {guardarTrama} = require('../bridge-serial-db/repositorioDB');
const {formatearTimestampMySQL} = require('../bridge-serial-db/frameParser');

const PUERTO_PRUEBA = Number(process.env.WS_TEST_PORT) || 3001;
const MODO_MANUAL = process.argv.includes('--manual');
const CARPETA_PUBLICA = path.resolve(__dirname, '../bridge-db-web/public');

function esperar(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function peticionHttpGet(url) {
    return new Promise((resolve, reject) => {
        http
                .get(url, (res) => {
                    let cuerpo = '';
                    res.setEncoding('utf8');
                    res.on('data', (chunk) => {
                        cuerpo += chunk;
                    });
                    res.on('end', () => {
                        resolve({status: res.statusCode, headers: res.headers, cuerpo});
                    });
                })
                .on('error', reject);
    });
}

async function obtenerMaxId(tabla) {
    const [fila] = await query(`SELECT COALESCE(MAX(id), 0) AS maxId FROM ${tabla}`);
    return Number(fila.maxId);
}

/**
 * Monta servidor HTTP + WebSocket temporal que implementa el contrato JSON
 * esperado por public/js/cliente-canal.js leyendo directo de MySQL.
 */
function crearServidorPruebasWS() {
    const servidorHttp = crearServidorHttp({carpetaPublica: CARPETA_PUBLICA});
    const wss = new WebSocketServer({server: servidorHttp});

    wss.on('connection', (ws) => {
        let suscripcion = null;
        let timer = null;
        let consultando = false;

        function limpiarSuscripcion() {
            if (timer) {
                clearInterval(timer);
                timer = null;
            }
            suscripcion = null;
        }

        function enviar(obj) {
            if (ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify(obj));
            }
        }

        ws.on('message', async (raw) => {
            let msg;
            try {
                msg = JSON.parse(String(raw));
            } catch (_err) {
                return enviar({evento: 'error', mensaje: 'JSON invalido'});
            }

            if (msg.accion === 'desuscribir') {
                limpiarSuscripcion();
                return;
            }

            if (msg.accion !== 'suscribir') {
                return;
            }

            limpiarSuscripcion();

            try {
                const tipo = String(msg.tipo || '').toLowerCase();
                const canal = Number(msg.canal);
                const limite = Number(msg.limite) || 50;
                const desdeId = Number(msg.desdeId) || 0;

                const serie = await obtenerSerieCanal(tipo, canal, {
                    limite,
                    desdeId: desdeId > 0 ? desdeId : undefined
                });

                suscripcion = {
                    tipo: serie.tipo,
                    canal: serie.canal,
                    ultimoId: serie.ultimoId
                };

                enviar({
                    evento: desdeId > 0 ? 'actualizacion' : 'serie',
                    ...serie
                });

                timer = setInterval(async () => {
                    if (!suscripcion || consultando || ws.readyState !== WebSocket.OPEN) {
                        return;
                    }
                    consultando = true;
                    try {
                        const delta = await obtenerSerieCanal(suscripcion.tipo, suscripcion.canal, {
                            desdeId: suscripcion.ultimoId,
                            limite: 50
                        });
                        if (delta.muestras.length > 0) {
                            suscripcion.ultimoId = delta.ultimoId;
                            enviar({
                                evento: 'actualizacion',
                                ...delta
                            });
                        }
                    } catch (err) {
                        enviar({evento: 'error', mensaje: err.message});
                    } finally {
                        consultando = false;
                    }
                }, 250);
            } catch (err) {
                enviar({evento: 'error', mensaje: err.message});
            }
        });

        ws.on('close', limpiarSuscripcion);
        ws.on('error', limpiarSuscripcion);
    });

    return {servidorHttp, wss};
}

function conectarYRecibirMensajes(url, mensajeInicial, cantidadEsperada, timeoutMs = 4000) {
    return new Promise((resolve, reject) => {
        const recibidos = [];
        const ws = new WebSocket(url);
        const limite = setTimeout(() => {
            ws.close();
            reject(
                    new Error(
                            `Timeout esperando ${cantidadEsperada} mensajes WS (recibidos: ${recibidos.length}).`
                            )
                    );
        }, timeoutMs);

        ws.on('open', () => {
            ws.send(JSON.stringify(mensajeInicial));
        });

        ws.on('message', (data) => {
            recibidos.push(JSON.parse(String(data)));
            if (recibidos.length >= cantidadEsperada) {
                clearTimeout(limite);
                resolve({ws, recibidos});
            }
        });

        ws.on('error', (err) => {
            clearTimeout(limite);
            reject(err);
        });
    });
}

async function ejecutarModoManual() {
    const info = await probarConexion();
    const {servidorHttp, wss} = crearServidorPruebasWS();

    await new Promise((resolve) => servidorHttp.listen(PUERTO_PRUEBA, resolve));

    console.log('===================================================================');
    console.log('  SERVIDOR DE PRUEBA EN VIVO — TAREA #31 (HU-06 CLIENTE WS)        ');
    console.log('===================================================================');
    console.log(`[DB] Conectado a ${info.database} (${info.version})`);
    console.log('[WS] Abre en tu navegador cualquiera de estas URLs de prueba:');
    console.log(`     -> http://localhost:${PUERTO_PRUEBA}/plantilla-base.html?tipo=analogico&canal=0`);
    console.log(`     -> http://localhost:${PUERTO_PRUEBA}/plantilla-base.html?tipo=analogico&canal=2`);
    console.log(`     -> http://localhost:${PUERTO_PRUEBA}/plantilla-base.html?tipo=digital&canal=0`);
    console.log(`     -> http://localhost:${PUERTO_PRUEBA}/plantilla-base.html?tipo=digital&canal=1`);
    console.log('\n[TIP] Si corres "npm run bridge:serial" + Proteus en otra consola,');
    console.log('      veras las filas llegar en tiempo real a la tabla. (Ctrl+C para salir)\n');

    const apagar = async () => {
        console.log('\n[TEST-WS] Cerrando servidor temporal...');
        wss.close();
        servidorHttp.close();
        await cerrarPool();
        process.exit(0);
    };

    process.on('SIGINT', apagar);
    process.on('SIGTERM', apagar);
}

async function ejecutarModoAutomatizado() {
    console.log('===================================================================');
    console.log('  DIAGNOSTICO TAREA #31 (HU-06): CLIENTE WEBSOCKET EN VIVO         ');
    console.log('===================================================================\n');

    let maxIdAnalogPrevio = null;
    let maxIdDigitalPrevio = null;
    const {servidorHttp, wss} = crearServidorPruebasWS();

    try {
        const info = await probarConexion();
        console.log(`[DB] Conectado a ${info.database} (${info.version})`);

        maxIdAnalogPrevio = await obtenerMaxId('canales_analogicos');
        maxIdDigitalPrevio = await obtenerMaxId('canales_digitales');

        await new Promise((resolve) => servidorHttp.listen(PUERTO_PRUEBA, resolve));

        // 1. Verificar entrega HTTP de los activos estaticos de Tarea #31
        console.log('\n[1/3] Verificando entrega HTTP de js/cliente-canal.js y plantilla-base.html...');
        const resJs = await peticionHttpGet(`http://localhost:${PUERTO_PRUEBA}/js/cliente-canal.js`);
        assert.strictEqual(resJs.status, 200);
        assert.ok(resJs.headers['content-type'].includes('javascript'));
        assert.ok(resJs.cuerpo.includes('ClienteCanalWS'));

        const resHtml = await peticionHttpGet(`http://localhost:${PUERTO_PRUEBA}/plantilla-base.html`);
        assert.strictEqual(resHtml.status, 200);
        assert.ok(resHtml.cuerpo.includes('js/cliente-canal.js'));
        assert.ok(resHtml.cuerpo.includes('id="cuerpo-tabla"'));
        console.log('  [OK] js/cliente-canal.js y plantilla-base.html servidos con 200 OK.');

        // 2. Verificar suscripcion inicial + streaming en vivo para canal analogico 0
        console.log('\n[2/3] Verificando suscripcion inicial y streaming en vivo (CH0 analogico)...');
        const urlWs = `ws://localhost:${PUERTO_PRUEBA}`;
        const promesaCh0 = conectarYRecibirMensajes(
                urlWs,
                {accion: 'suscribir', tipo: 'analogico', canal: 0, limite: 10},
                2,
                4000
                );

        await esperar(350);
        await guardarTrama({
            timestamp: formatearTimestampMySQL(new Date()),
            analogChannels: [3.456, 1.2, 2.3, 4.4],
            analogCounts: [176, 61, 117, 224],
            digitalChannels: [1, 0]
        });

        const {ws: wsCh0, recibidos: msgsCh0} = await promesaCh0;
        wsCh0.close();

        assert.strictEqual(msgsCh0[0].evento, 'serie');
        assert.strictEqual(msgsCh0[0].tipo, 'analogico');
        assert.strictEqual(msgsCh0[0].canal, 0);

        assert.strictEqual(msgsCh0[1].evento, 'actualizacion');
        assert.strictEqual(msgsCh0[1].muestras.length, 1);
        assert.strictEqual(msgsCh0[1].muestras[0].dato, 3.456);
        console.log(
                `  [OK] CH0 recibio evento "serie" (${msgsCh0[0].muestras.length} filas) y "actualizacion" en vivo (${msgsCh0[1].muestras[0].dato.toFixed(3)} V @ ${msgsCh0[1].muestras[0].tiempo}).`
                );

        // 3. Verificar suscripcion y streaming en vivo para entrada digital 0
        console.log('\n[3/3] Verificando suscripcion y streaming en vivo (D0 digital)...');
        const promesaD0 = conectarYRecibirMensajes(
                urlWs,
                {accion: 'suscribir', tipo: 'digital', canal: 0, limite: 10},
                2,
                4000
                );

        await esperar(350);
        await guardarTrama({
            timestamp: formatearTimestampMySQL(new Date()),
            analogChannels: [1.0, 2.0, 3.0, 4.0],
            analogCounts: [51, 102, 153, 204],
            digitalChannels: [0, 1]
        });

        const {ws: wsD0, recibidos: msgsD0} = await promesaD0;
        wsD0.close();

        assert.strictEqual(msgsD0[0].evento, 'serie');
        assert.strictEqual(msgsD0[1].evento, 'actualizacion');
        assert.strictEqual(msgsD0[1].muestras[0].dato, 0);
        console.log(
                `  [OK] D0 recibio evento "serie" y "actualizacion" en vivo (dato=${msgsD0[1].muestras[0].dato} @ ${msgsD0[1].muestras[0].tiempo}).`
                );

        console.log('\n===================================================================');
        console.log('  RESULTADO: [OK] TAREA #31 VERIFICADA EXITOSAMENTE');
        console.log('===================================================================');
    } catch (error) {
        console.error('\n[ERROR] Fallo en la verificacion de Tarea #31:', error.message);
        process.exitCode = 1;
    } finally {
        wss.close();
        servidorHttp.close();

        try {
            if (maxIdAnalogPrevio !== null) {
                await query('DELETE FROM canales_analogicos WHERE id > ?', [maxIdAnalogPrevio]);
            }
            if (maxIdDigitalPrevio !== null) {
                await query('DELETE FROM canales_digitales WHERE id > ?', [maxIdDigitalPrevio]);
            }
        } catch (cleanupErr) {
            console.warn('[AVISO] Error limpiando filas temporales:', cleanupErr.message);
        }

        await cerrarPool();
    }
}

if (MODO_MANUAL) {
    ejecutarModoManual();
} else {
    ejecutarModoAutomatizado();
}