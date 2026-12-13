/**
 * Verificacion de las Tareas #18, #19 y #35:  npm run test:ws-server
 *   1. (#18) El servidor HTTP entrega el portal y las 8 paginas (tambien sin ".html").
 *   2. (#19) Varios clientes con suscripciones independientes reciben solo sus canales,
 *            sin filas repetidas, y un canal sin suscriptores deja de consultarse.
 *   3. (#35) Conmutacion por WebSocket: confirmacion al que la pide, aviso a los
 *            demas usuarios y deteccion de cambios hechos directamente en MySQL.
 * Al final borra las filas de prueba y restaura el estado de las salidas.
 */

const assert = require('assert');
const http = require('http');
const path = require('path');
const {WebSocket} = require('ws');
const {query, probarConexion, cerrarPool} = require('../config/db');
const {crearServidorHttp, verificarPaginas, PAGINAS_LABORATORIO} = require('../bridge-db-web/servidorHttp');
const {ServidorWebSocket} = require('../bridge-db-web/servidorWebSocket');
const {obtenerTodasLasSalidas} = require('../bridge-db-web/repositorioWebDB');
const {guardarTrama} = require('../bridge-serial-db/repositorioDB');
const {formatearTimestampMySQL} = require('../bridge-serial-db/frameParser');

const PUERTO = Number(process.env.WS_TEST_PORT) || 3002;
const CARPETA_PUBLICA = path.resolve(__dirname, '../bridge-db-web/public');

function esperar(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function pedirHttp(ruta) {
    return new Promise((resolve, reject) => {
        http.get(`http://localhost:${PUERTO}${ruta}`, (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode));
        }).on('error', reject);
    });
}

/**
 * Cliente de prueba: guarda todos los mensajes y permite esperar uno concreto.
 */
async function crearCliente(nombre) {
    const ws = new WebSocket(`ws://localhost:${PUERTO}`);
    const cliente = {nombre, ws, mensajes: []};
    ws.on('message', (datos) => cliente.mensajes.push(JSON.parse(String(datos))));
    await new Promise((resolve, reject) => {
        ws.once('open', resolve);
        ws.once('error', reject);
    });
    cliente.enviar = (obj) => ws.send(JSON.stringify(obj));
    cliente.esperarMensaje = async (condicion, timeoutMs = 3000) => {
        const limite = Date.now() + timeoutMs;
        while (Date.now() < limite) {
            const encontrado = cliente.mensajes.find(condicion);
            if (encontrado) {
                return encontrado;
            }
            await esperar(20);
        }
        throw new Error(`${nombre}: no llego el mensaje esperado en ${timeoutMs} ms`);
    };
    return cliente;
}

function idsRecibidos(cliente, tipo, canal) {
    return cliente.mensajes
            .filter((m) => m.tipo === tipo && m.canal === canal && Array.isArray(m.muestras))
            .flatMap((m) => m.muestras.map((x) => x.id));
}

async function insertarTrama(analogicos, digitales) {
    await guardarTrama({
        timestamp: formatearTimestampMySQL(new Date()),
        analogChannels: analogicos,
        analogCounts: analogicos.map((v) => Math.round((v * 255) / 5)),
        digitalChannels: digitales
    });
}

async function main() {
    console.log('===================================================================');
    console.log('  DIAGNOSTICO TAREAS #18, #19 y #35: HTTP + WEBSOCKET              ');
    console.log('===================================================================\n');

    const servidorHttp = crearServidorHttp({carpetaPublica: CARPETA_PUBLICA});
    const servidorWs = new ServidorWebSocket({servidorHttp, periodoMs: 150});
    const clientes = [];
    let previos = null;

    try {
        const info = await probarConexion();
        console.log(`[DB] Conectado a ${info.database} (${info.version})`);
        previos = {
            analogico: Number((await query('SELECT COALESCE(MAX(id),0) AS m FROM canales_analogicos'))[0].m),
            digital: Number((await query('SELECT COALESCE(MAX(id),0) AS m FROM canales_digitales'))[0].m),
            historial: Number((await query('SELECT COALESCE(MAX(id),0) AS m FROM salidas_digitales_historial'))[0].m),
            salidas: await obtenerTodasLasSalidas()
        };
        await query('UPDATE salidas_digitales SET estado = 0 WHERE canal IN (0, 1)');

        await new Promise((resolve) => servidorHttp.listen(PUERTO, resolve));
        servidorWs.iniciar();

        // ---------------- 1. Tarea #18 ----------------
        console.log('\n[1/3] Tarea #18: portal y 8 paginas por HTTP...');
        assert.deepStrictEqual(await verificarPaginas(CARPETA_PUBLICA), []);
        for (const pagina of ['/', ...PAGINAS_LABORATORIO.map((p) => '/' + p)]) {
            assert.strictEqual(await pedirHttp(pagina), 200, `GET ${pagina}`);
        }
        assert.strictEqual(await pedirHttp('/ToggleDigital1'), 200);
        assert.strictEqual(await pedirHttp('/js/cliente-salida.js'), 200);
        assert.strictEqual(await pedirHttp('/css/salida.css'), 200);
        assert.strictEqual(await pedirHttp('/ViewChannel9.html'), 404);
        console.log('  [OK] "/" + 8 paginas -> 200; "/ToggleDigital1" sin extension -> 200; pagina inexistente -> 404.');

        // ---------------- 2. Tarea #19 ----------------
        console.log('\n[2/3] Tarea #19: suscripciones independientes y varios usuarios...');
        const ana = await crearCliente('Ana'); // CH0
        const beto = await crearCliente('Beto'); // CH0 y CH2 en la misma conexion
        const caro = await crearCliente('Caro'); // D1
        clientes.push(ana, beto, caro);

        ana.enviar({accion: 'suscribir', tipo: 'analogico', canal: 0, limite: 5});
        beto.enviar({accion: 'suscribir', tipo: 'analogico', canal: 0, limite: 5});
        beto.enviar({accion: 'suscribir', tipo: 'analogico', canal: 2, limite: 5});
        caro.enviar({accion: 'suscribir', tipo: 'digital', canal: 1, limite: 5});
        await ana.esperarMensaje((m) => m.evento === 'serie' && m.canal === 0);
        await beto.esperarMensaje((m) => m.evento === 'serie' && m.canal === 2);
        await caro.esperarMensaje((m) => m.evento === 'serie' && m.tipo === 'digital');

        const stats = servidorWs.getEstadisticas();
        assert.strictEqual(stats.suscripciones['analogico:0'], 2);
        assert.strictEqual(stats.suscripciones['analogico:2'], 1);
        assert.strictEqual(stats.suscripciones['digital:1'], 1);

        const antes = ana.mensajes.length;
        for (let i = 0; i < 5; i += 1) {
            await insertarTrama([1 + i * 0.1, 2, 3 + i * 0.1, 4], [i % 2, (i + 1) % 2]);
            await esperar(60);
        }
        await esperar(500);

        const nuevosAna = idsRecibidos(ana, 'analogico', 0).filter((id) => id > previos.analogico);
        const nuevosBetoCh0 = idsRecibidos(beto, 'analogico', 0).filter((id) => id > previos.analogico);
        const nuevosBetoCh2 = idsRecibidos(beto, 'analogico', 2).filter((id) => id > previos.analogico);
        const nuevosCaro = idsRecibidos(caro, 'digital', 1).filter((id) => id > previos.digital);

        assert.strictEqual(nuevosAna.length, 5, 'Ana debe recibir las 5 muestras de CH0');
        assert.strictEqual(new Set(nuevosAna).size, 5, 'sin repetidas');
        assert.deepStrictEqual(nuevosBetoCh0, nuevosAna, 'Beto recibe lo mismo que Ana en CH0');
        assert.strictEqual(nuevosBetoCh2.length, 5);
        assert.strictEqual(nuevosCaro.length, 5);
        assert.ok(ana.mensajes.slice(antes).every((m) => m.canal === 0), 'Ana solo recibe CH0');
        assert.ok(caro.mensajes.every((m) => m.tipo === 'digital'), 'Caro solo recibe D1');
        console.log(`  [OK] Ana(CH0)=${nuevosAna.length}, Beto(CH0)=${nuevosBetoCh0.length}, ` +
                `Beto(CH2)=${nuevosBetoCh2.length}, Caro(D1)=${nuevosCaro.length} muestras nuevas, 0 repetidas.`);

        beto.enviar({accion: 'desuscribir', tipo: 'analogico', canal: 2});
        caro.ws.close();
        await esperar(200);
        const despues = servidorWs.getEstadisticas().suscripciones;
        assert.strictEqual(despues['analogico:2'], undefined);
        assert.strictEqual(despues['digital:1'], undefined);
        assert.strictEqual(despues['analogico:0'], 2);
        console.log('  [OK] Al desuscribirse o cerrar la pestana, el canal deja de consultarse.');

        ana.enviar({accion: 'suscribir', tipo: 'analogico', canal: 7});
        const errorCanal = await ana.esperarMensaje((m) => m.evento === 'error');
        ana.ws.send('esto no es JSON');
        await ana.esperarMensaje((m) => m.evento === 'error' && m.mensaje.includes('JSON'));
        console.log(`  [OK] Canal invalido y JSON invalido responden con error ("${errorCanal.mensaje}").`);

        // ---------------- 3. Tarea #35 ----------------
        console.log('\n[3/3] Tarea #35: conmutacion por WebSocket y confirmacion...');
        const toggleA = await crearCliente('ToggleA');
        const toggleB = await crearCliente('ToggleB');
        clientes.push(toggleA, toggleB);
        toggleA.enviar({accion: 'suscribir', tipo: 'salida', canal: 0});
        toggleB.enviar({accion: 'suscribir', tipo: 'salida', canal: 0});
        const inicial = await toggleA.esperarMensaje((m) => m.evento === 'estado_salida');
        await toggleB.esperarMensaje((m) => m.evento === 'estado_salida');
        assert.strictEqual(inicial.estado, 0);
        assert.ok(Array.isArray(inicial.historial));

        toggleA.enviar({accion: 'conmutar', canal: 0, idSolicitud: 'A-1'});
        const conf = await toggleA.esperarMensaje((m) => m.evento === 'confirmacion' && m.idSolicitud === 'A-1');
        assert.strictEqual(conf.ok, true);
        assert.strictEqual(conf.estadoAnterior, 0);
        assert.strictEqual(conf.estado, 1);
        const avisoB = await toggleB.esperarMensaje((m) => m.evento === 'estado_salida' && m.origen === 'web');
        assert.strictEqual(avisoB.estado, 1);
        const enDb = (await query('SELECT estado FROM salidas_digitales WHERE canal = 0'))[0].estado;
        assert.strictEqual(Number(enDb), 1);
        console.log('  [OK] ToggleA conmuta 0 -> 1: recibe confirmacion; ToggleB recibe el aviso; MySQL quedo en 1.');

        toggleA.enviar({accion: 'establecer', canal: 0, estado: 1, idSolicitud: 'A-2'});
        const sinCambio = await toggleA.esperarMensaje((m) => m.idSolicitud === 'A-2');
        assert.strictEqual(sinCambio.ok, true);
        assert.strictEqual(sinCambio.cambio, false);
        console.log('  [OK] "establecer 1" cuando ya esta en 1 -> confirmacion con cambio=false.');

        // Doble clic: dos solicitudes seguidas; la segunda se rechaza mientras la primera esta en curso
        toggleA.enviar({accion: 'conmutar', canal: 0, idSolicitud: 'A-3'});
        toggleA.enviar({accion: 'conmutar', canal: 0, idSolicitud: 'A-4'});
        const r3 = await toggleA.esperarMensaje((m) => m.idSolicitud === 'A-3');
        const r4 = await toggleA.esperarMensaje((m) => m.idSolicitud === 'A-4');
        assert.strictEqual(r3.ok, true);
        assert.strictEqual(r4.ok, false);
        console.log(`  [OK] Doble clic: la 1a conmuta (estado ${r3.estado}); la 2a se rechaza ("${r4.mensaje}").`);

        await query('UPDATE salidas_digitales SET estado = 1 - estado WHERE canal = 0');
        const externo = await toggleB.esperarMensaje((m) => m.evento === 'estado_salida' && m.origen === 'externo');
        assert.strictEqual(externo.estado, 1);
        console.log('  [OK] Cambio hecho directamente en MySQL detectado y avisado a las paginas (origen "externo").');

        toggleA.enviar({accion: 'conmutar', canal: 5, idSolicitud: 'A-5'});
        const r5 = await toggleA.esperarMensaje((m) => m.idSolicitud === 'A-5');
        assert.strictEqual(r5.ok, false);
        console.log(`  [OK] Salida invalida -> confirmacion ok=false ("${r5.mensaje}").`);

        console.log('\n===================================================================');
        console.log('  RESULTADO: [OK] TAREAS #18, #19 y #35 VERIFICADAS');
        console.log('===================================================================');
    } catch (error) {
        console.error('\n[ERROR] Fallo en la verificacion:', error.message);
        process.exitCode = 1;
    } finally {
        clientes.forEach((c) => c.ws.close());
        await servidorWs.detener();
        servidorHttp.close();
        try {
            if (previos) {
                await query('DELETE FROM canales_analogicos WHERE id > ?', [previos.analogico]);
                await query('DELETE FROM canales_digitales WHERE id > ?', [previos.digital]);
                for (const s of previos.salidas) {
                    await query('UPDATE salidas_digitales SET estado = ? WHERE canal = ?', [s.estado, s.canal]);
                }
                await query('DELETE FROM salidas_digitales_historial WHERE id > ?', [previos.historial]);
            }
        } catch (errorLimpieza) {
            console.warn('[AVISO] No se pudo completar la limpieza:', errorLimpieza.message);
        }
        await cerrarPool();
    }
}

main();