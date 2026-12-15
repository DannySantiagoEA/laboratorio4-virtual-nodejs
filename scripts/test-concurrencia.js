/**
 * Pruebas de concurrencia del portal web (Tarea #21, HU-04):  npm run test:concurrencia
 *
 * Simula varias PESTANAS abiertas en paralelo (cada pestana = una conexion WebSocket con la
 * misma suscripcion que haria su pagina) mientras entran tramas a MySQL, y verifica:
 *   1. Sin perdidas ni repetidas: cada pestana recibe EXACTAMENTE las filas que hay en MySQL
 *      para su canal, en orden, y todas las pestanas del mismo canal reciben lo mismo.
 *   2. Aislamiento: ninguna pestana recibe mensajes de canales a los que no se suscribio.
 *   3. Consultas: el servidor hace UNA consulta por canal y ciclo, sin importar cuantas
 *      pestanas lo miren (con N pestanas por canal no se multiplican las consultas).
 *   4. Latencia: tiempo entre que la fila se guarda en MySQL y llega a la pestana.
 *   5. Trafico: mensajes y bytes por pestana; los mensajes enviados por el servidor
 *      coinciden con los recibidos por las pestanas (no se pierde ni se duplica nada).
 *   6. Conmutaciones simultaneas desde varias pestanas de ToggleDigital: todas confirman,
 *      todas las pestanas terminan con el mismo estado que MySQL y el historial cuadra.
 *   7. Reconexion: una pestana que se cae y vuelve con su ultimo id recibe solo lo que le faltaba.
 *   8. Limites: 9a suscripcion, JSON invalido y mensajes de mas de 4 KB.
 *
 * Uso:
 *   npm run test:concurrencia                       (5 pestanas por pagina, 15 s)
 *   npm run test:concurrencia -- --pestanas=10 --seg=30 --ts=125
 * Opciones:  --pestanas=N (por cada una de las 8 paginas)  --seg=S  --ts=ms (entre tramas)
 *            --periodo=ms (consulta del servidor WebSocket, 250 por defecto)
 *
 * IMPORTANTE: cerrar antes `npm run bridge:serial` y `npm run bridge:web`. La prueba inserta
 * filas de prueba y al final BORRA todas las filas nuevas (id mayor al que habia al empezar)
 * y restaura el estado de las salidas.
 */

'use strict';

const http = require('http');
const path = require('path');
const {performance} = require('perf_hooks');
const {WebSocket} = require('ws');
const {query, probarConexion, cerrarPool} = require('../config/db');
const {crearServidorHttp} = require('../bridge-db-web/servidorHttp');
const {ServidorWebSocket} = require('../bridge-db-web/servidorWebSocket');
const repo = require('../bridge-db-web/repositorioWebDB');
const {guardarTrama} = require('../bridge-serial-db/repositorioDB');
const {formatearTimestampMySQL} = require('../bridge-serial-db/frameParser');

const PUERTO = Number(process.env.WS_TEST_PORT) || 3004;
const CARPETA_PUBLICA = path.resolve(__dirname, '../bridge-db-web/public');

/** Las 8 paginas del portal y la suscripcion que hace cada una. */
const PAGINAS = [
    {nombre: 'ViewChannel0', tipo: 'analogico', canal: 0},
    {nombre: 'ViewChannel1', tipo: 'analogico', canal: 1},
    {nombre: 'ViewChannel2', tipo: 'analogico', canal: 2},
    {nombre: 'ViewChannel3', tipo: 'analogico', canal: 3},
    {nombre: 'ViewDigital0', tipo: 'digital', canal: 0},
    {nombre: 'ViewDigital1', tipo: 'digital', canal: 1},
    {nombre: 'ToggleDigital0', tipo: 'salida', canal: 0},
    {nombre: 'ToggleDigital1', tipo: 'salida', canal: 1}
];

function leerOpciones(argv) {
    const op = {pestanas: 5, seg: 15, ts: 125, periodo: 250};
    argv.slice(2).forEach((a) => {
        const m = /^--(pestanas|seg|ts|periodo)=(\d+)$/.exec(a);
        if (m && Number(m[2]) > 0) {
            op[m[1]] = Number(m[2]);
        }
    });
    return op;
}

const esperar = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function percentil(valores, p) {
    if (valores.length === 0) {
        return 0;
    }
    const s = [...valores].sort((a, b) => a - b);
    return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
}

function pedirHttp(ruta) {
    return new Promise((resolve, reject) => {
        http.get(`http://localhost:${PUERTO}${ruta}`, (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode));
        }).on('error', reject);
    });
}

/** Una pestana: una conexion WebSocket que registra todo lo que recibe. */
async function abrirPestana(pagina, indice) {
    const ws = new WebSocket(`ws://localhost:${PUERTO}`);
    const p = {
        id: `${pagina.nombre}#${indice + 1}`, pagina, ws,
        mensajes: [], bytes: 0, cierre: null,
        ids: [], serieInicial: null, latenciasPorMensaje: [], ajenos: 0, avisosSalida: []
    };
    ws.on('message', (datos) => {
        const recibidoMs = Date.now();
        const texto = String(datos);
        p.bytes += Buffer.byteLength(texto);
        const m = JSON.parse(texto);
        p.mensajes.push(m);
        if (m.tipo !== undefined && (m.tipo !== pagina.tipo || m.canal !== pagina.canal)) {
            p.ajenos += 1;
        }
        if (m.evento === 'serie') {
            p.serieInicial = m;
        } else if (m.evento === 'actualizacion' && Array.isArray(m.muestras)) {
            const lat = [];
            m.muestras.forEach((x) => {
                p.ids.push(x.id);
                lat.push(recibidoMs - new Date(String(x.tiempo).replace(' ', 'T')).getTime());
            });
            p.latenciasPorMensaje.push(lat);
        } else if (m.evento === 'estado_salida') {
            p.avisosSalida.push(m);
        }
    });
    ws.on('close', (codigo) => {
        p.cierre = codigo;
    });
    await new Promise((resolve, reject) => {
        ws.once('open', resolve);
        ws.once('error', reject);
    });
    p.enviar = (obj) => ws.send(JSON.stringify(obj));
    p.esperar = async (condicion, timeoutMs = 4000) => {
        const limite = Date.now() + timeoutMs;
        while (Date.now() < limite) {
            const hallado = p.mensajes.find(condicion);
            if (hallado) {
                return hallado;
            }
            await esperar(15);
        }
        throw new Error(`${p.id}: no llego el mensaje esperado en ${timeoutMs} ms`);
    };
    return p;
}

async function main() {
    const op = leerOpciones(process.argv);
    const fallos = [];
    const verificar = (nombre, ok, detalle) => {
        console.log(`  [${ok ? 'OK' : 'FALLA'}] ${nombre}${detalle ? ' -> ' + detalle : ''}`);
        if (!ok) {
            fallos.push(nombre);
        }
    };

    console.log('===================================================================');
    console.log('  PRUEBAS DE CONCURRENCIA (TAREA #21): VARIAS PESTANAS EN PARALELO ');
    console.log('===================================================================');
    console.log(`  ${op.pestanas} pestanas x ${PAGINAS.length} paginas = ${op.pestanas * PAGINAS.length} conexiones | ` +
        `${op.seg} s | trama cada ${op.ts} ms | consulta WS cada ${op.periodo} ms\n`);

    const servidorHttp = crearServidorHttp({carpetaPublica: CARPETA_PUBLICA});
    const servidorWs = new ServidorWebSocket({servidorHttp, periodoMs: op.periodo});
    const pestanas = [];
    let previos = null;

    // Contador de consultas de datos que hace el servidor a MySQL
    const consultas = {n: 0};
    ['obtenerMuestrasAnalogicasDesde', 'obtenerMuestrasDigitalesDesde'].forEach((nombre) => {
        const original = repo[nombre];
        repo[nombre] = (...args) => {
            consultas.n += 1;
            return original(...args);
        };
    });

    try {
        const info = await probarConexion();
        console.log(`[DB] Conectado a ${info.database} (${info.version})`);
        const maximo = async (tabla) => Number((await query(`SELECT COALESCE(MAX(id),0) AS m FROM ${tabla}`))[0].m);
        previos = {
            analogico: await maximo('canales_analogicos'),
            digital: await maximo('canales_digitales'),
            historial: await maximo('salidas_digitales_historial'),
            salidas: await repo.obtenerTodasLasSalidas()
        };
        await query('UPDATE salidas_digitales SET estado = 0 WHERE canal IN (0, 1)');

        await new Promise((resolve) => servidorHttp.listen(PUERTO, resolve));
        servidorWs.iniciar();

        // ---------------- 1. Apertura masiva ----------------
        console.log('\n[1/6] Abriendo todas las pestanas a la vez...');
        const t0 = performance.now();
        const creaciones = [];
        for (let i = 0; i < op.pestanas; i += 1) {
            PAGINAS.forEach((pagina) => creaciones.push(abrirPestana(pagina, i)));
        }
        pestanas.push(...await Promise.all(creaciones));
        pestanas.forEach((p) => p.enviar({accion: 'suscribir', tipo: p.pagina.tipo, canal: p.pagina.canal, limite: 50}));
        await Promise.all(pestanas.map((p) => p.esperar((m) => m.evento === 'serie' || m.evento === 'estado_salida')));
        const msApertura = performance.now() - t0;
        const stats0 = servidorWs.getEstadisticas();
        verificar('Todas las pestanas conectan y reciben su estado inicial',
            stats0.clientesConectados === pestanas.length,
            `${stats0.clientesConectados} conexiones en ${msApertura.toFixed(0)} ms`);
        verificar('Cada canal tiene sus pestanas suscritas',
            PAGINAS.every((pg) => stats0.suscripciones[`${pg.tipo}:${pg.canal}`] === op.pestanas),
            `${op.pestanas} suscriptores en cada uno de los 8 canales`);
        verificar('Las 8 paginas HTML se sirven con las conexiones abiertas',
            (await Promise.all(PAGINAS.map((pg) => pedirHttp(`/${pg.nombre}.html`)))).every((c) => c === 200));

        // ---------------- 2. Flujo de datos con reconexion ----------------
        console.log(`\n[2/6] Entrando tramas durante ${op.seg} s (una pestana de CH0 se cae y vuelve)...`);
        const consultasAntes = consultas.n;
        const msgsAntes = servidorWs.getEstadisticas().mensajesEnviados;
        const tInicio = Date.now();
        const totalTramas = Math.floor((op.seg * 1000) / op.ts);
        const victima = pestanas.find((p) => p.pagina.nombre === 'ViewChannel0');
        let reconectada = null;
        let ultimoVisto = 0;
        for (let k = 0; k < totalTramas; k += 1) {
            const cuentas = [(k * 5) % 256, Math.round(127.5 + 127.5 * Math.sin(k / 8)), (k * 11) % 256, 204];
            await guardarTrama({
                timestamp: formatearTimestampMySQL(new Date()),
                analogChannels: cuentas.map((c) => Number(((c * 5) / 255).toFixed(3))),
                analogCounts: cuentas,
                digitalChannels: [Math.floor(k / 7) % 2, Math.floor(k / 11) % 2]
            });
            if (k === Math.floor(totalTramas * 0.4)) { // la pestana se cae
                victima.ws.close();
                await esperar(40); // ya no llega nada mas a esa pestana
            }
            if (k === Math.floor(totalTramas * 0.55)) { // y vuelve diciendo cual fue su ultima fila
                ultimoVisto = Math.max(victima.serieInicial.ultimoId, ...victima.ids);
                reconectada = await abrirPestana(victima.pagina, 99);
                pestanas.push(reconectada);
                reconectada.enviar({accion: 'suscribir', tipo: 'analogico', canal: 0, desdeId: ultimoVisto});
            }
            await esperar(Math.max(0, tInicio + (k + 1) * op.ts - Date.now()));
        }
        await esperar(op.periodo * 3 + 300);
        const duracionMs = Date.now() - tInicio;
        const consultasHechas = consultas.n - consultasAntes;
        const msgsServidor = servidorWs.getEstadisticas().mensajesEnviados - msgsAntes;

        // ---------------- 3. Verificacion contra MySQL ----------------
        console.log('\n[3/6] Contrastando lo recibido por cada pestana con MySQL...');
        const idsDb = {};
        for (const pg of PAGINAS.filter((x) => x.tipo !== 'salida')) {
            const tabla = pg.tipo === 'analogico' ? 'canales_analogicos' : 'canales_digitales';
            const minimo = pg.tipo === 'analogico' ? previos.analogico : previos.digital;
            idsDb[`${pg.tipo}:${pg.canal}`] = (await query(
                `SELECT id FROM ${tabla} WHERE canal = ? AND id > ? ORDER BY id`, [pg.canal, minimo])).map((f) => Number(f.id));
        }
        const igual = (a, b) => JSON.stringify(a) === JSON.stringify(b);
        const datos = pestanas.filter((p) => p.pagina.tipo !== 'salida' && p !== victima && p !== reconectada);
        const exactas = datos.filter((p) => igual(p.ids, idsDb[`${p.pagina.tipo}:${p.pagina.canal}`]));
        verificar(`Sin perdidas ni repetidas: ${exactas.length} de ${datos.length} pestanas reciben exactamente las filas de MySQL`,
            exactas.length === datos.length,
            `CH0=${idsDb['analogico:0'].length} filas, D1=${idsDb['digital:1'].length} filas`);
        verificar('Las filas llegan en orden creciente de id',
            datos.every((p) => p.ids.every((id, i) => i === 0 || id > p.ids[i - 1])));
        verificar('Ninguna pestana recibe mensajes de otros canales', pestanas.every((p) => p.ajenos === 0),
            `${pestanas.reduce((s, p) => s + p.ajenos, 0)} mensajes ajenos`);
        const pestanasCh0 = datos.filter((p) => p.pagina.nombre === 'ViewChannel0');
        verificar(`Las ${pestanasCh0.length} pestanas de CH0 que no se cayeron reciben la misma secuencia`,
            pestanasCh0.every((p) => igual(p.ids, pestanasCh0[0].ids)));

        const completasCh0 = idsDb['analogico:0'];
        verificar('Reconexion: la pestana que vuelve recibe solo lo que le faltaba, sin repetidas',
            igual(reconectada.ids, completasCh0.filter((id) => id > ultimoVisto)),
            `${reconectada.ids.length} filas tras volver, desde el id ${ultimoVisto}`);
        verificar('Reconexion: lo de antes de caerse + lo de despues = todas las filas de MySQL (sin huecos)',
            igual([...victima.ids, ...reconectada.ids], completasCh0),
            `${victima.ids.length} + ${reconectada.ids.length} de ${completasCh0.length}`);

        // ---------------- 4. Consultas, latencia y trafico ----------------
        console.log('\n[4/6] Consultas a MySQL, latencia y trafico...');
        const ciclosMax = Math.ceil(duracionMs / op.periodo) + 1;
        const topeConsultas = 6 * ciclosMax + 2; // 6 canales de datos, 1 consulta por canal y ciclo
        verificar('Una consulta por canal y ciclo (no una por pestana)',
            consultasHechas <= topeConsultas,
            `${consultasHechas} consultas (tope compartido ${topeConsultas}; sin compartir serian hasta ${topeConsultas * op.pestanas})`);

        // La primera actualizacion de la pestana reconectada es la "puesta al dia" de lo que se perdio
        // mientras estuvo caida: su retraso es el tiempo que estuvo desconectada, no latencia del servidor.
        const lat = pestanas.flatMap((p) => (p === reconectada ? p.latenciasPorMensaje.slice(1) : p.latenciasPorMensaje).flat())
            .filter((x) => Number.isFinite(x));
        const p50 = percentil(lat, 50);
        const p95 = percentil(lat, 95);
        const maxLat = lat.length ? Math.max(...lat) : 0;
        verificar('Latencia MySQL -> pestana aceptable (p95 < 1000 ms, max < 2000 ms)',
            lat.length > 0 && p95 < 1000 && maxLat < 2000,
            `p50 ${p50.toFixed(0)} ms | p95 ${p95.toFixed(0)} ms | max ${maxLat.toFixed(0)} ms (${lat.length} muestras)`);

        const actualizacionesRecibidas = pestanas.reduce(
            (s, p) => s + p.mensajes.filter((m) => m.evento === 'actualizacion').length, 0);
        verificar('Mensajes enviados por el servidor = mensajes recibidos por las pestanas (tolerancia 2 por el cierre de la caida)',
            Math.abs(msgsServidor - actualizacionesRecibidas) <= 2,
            `servidor ${msgsServidor} | pestanas ${actualizacionesRecibidas}`);

        console.log('\n  Trafico por pestana (promedio)       mensajes   mensajes/s   KB recibidos   filas');
        PAGINAS.filter((x) => x.tipo !== 'salida').forEach((pg) => {
            const grupo = datos.filter((p) => p.pagina === pg);
            const msgs = grupo.reduce((s, p) => s + p.mensajes.filter((m) => m.evento === 'actualizacion').length, 0) / grupo.length;
            const bytes = grupo.reduce((s, p) => s + p.bytes, 0) / grupo.length;
            console.log(`    ${pg.nombre.padEnd(34)}${msgs.toFixed(0).padStart(6)}${(msgs / (duracionMs / 1000)).toFixed(1).padStart(12)}` +
                `${(bytes / 1024).toFixed(1).padStart(14)}${String(grupo[0].ids.length).padStart(9)}`);
        });

        // ---------------- 5. Conmutaciones simultaneas ----------------
        console.log('\n[5/6] Conmutaciones simultaneas desde todas las pestanas de ToggleDigital...');
        for (const canal of [0, 1]) {
            const toggles = pestanas.filter((p) => p.pagina.tipo === 'salida' && p.pagina.canal === canal);
            const webAntes = toggles.map((p) => p.avisosSalida.filter((a) => a.origen === 'web').length);
            const historialAntes = Number((await query('SELECT COUNT(*) AS c FROM salidas_digitales_historial WHERE canal = ?', [canal]))[0].c);
            toggles.forEach((p) => p.enviar({accion: 'conmutar', canal, idSolicitud: `${p.id}-c`}));
            const confirmaciones = await Promise.all(
                toggles.map((p) => p.esperar((m) => m.evento === 'confirmacion' && m.idSolicitud === `${p.id}-c`)));
            await esperar(op.periodo * 3 + 300); // deja que lleguen los avisos y las correcciones
            const enDb = Number((await query('SELECT estado FROM salidas_digitales WHERE canal = ?', [canal]))[0].estado);
            const historialDespues = Number((await query('SELECT COUNT(*) AS c FROM salidas_digitales_historial WHERE canal = ?', [canal]))[0].c);
            const esperadoFinal = toggles.length % 2; // partia de 0
            verificar(`Salida ${canal}: ${toggles.length} conmutaciones simultaneas, todas confirmadas`,
                confirmaciones.every((c) => c.ok === true && c.cambio === true));
            verificar(`Salida ${canal}: estado final en MySQL correcto (${toggles.length} cambios desde 0 -> ${esperadoFinal})`,
                enDb === esperadoFinal, `MySQL=${enDb}`);
            const ultimos = toggles.map((p) => p.avisosSalida[p.avisosSalida.length - 1]);
            verificar(`Salida ${canal}: todas las pestanas terminan mostrando el mismo estado que MySQL`,
                ultimos.every((a) => a && a.estado === enDb),
                `ultimo aviso de cada pestana: [${ultimos.map((a) => (a ? a.estado : '?')).join(', ')}]`);
            verificar(`Salida ${canal}: cada pestana recibe un aviso por cada cambio hecho desde la web`,
                toggles.every((p, i) => p.avisosSalida.filter((a) => a.origen === 'web').length - webAntes[i] === toggles.length),
                `${toggles.length} avisos por pestana`);
            const externos = toggles.reduce((s, p) => s + p.avisosSalida.filter((a) => a.origen === 'externo').length, 0);
            if (externos > 0) {
                console.log(`  [INFO] Salida ${canal}: ${externos} aviso(s) "externo" extra: el servidor corrigio un orden de llegada distinto al de MySQL`);
            }
            verificar(`Salida ${canal}: el historial registra cada cambio`,
                historialDespues - historialAntes === toggles.length, `+${historialDespues - historialAntes} filas`);
        }

        // ---------------- 6. Limites y mensajes invalidos ----------------
        console.log('\n[6/6] Limites del servidor...');
        const completa = await abrirPestana({nombre: 'usuario-avanzado', tipo: undefined, canal: undefined}, 0);
        pestanas.push(completa);
        PAGINAS.forEach((pg) => completa.enviar({accion: 'suscribir', tipo: pg.tipo, canal: pg.canal, limite: 5}));
        await esperar(700);
        const iniciales = completa.mensajes.filter((m) => m.evento === 'serie' || m.evento === 'estado_salida').length;
        verificar('Una sola conexion puede mirar los 8 canales a la vez', iniciales === 8, `${iniciales} suscripciones atendidas`);
        completa.ws.send('{esto no es json');
        await completa.esperar((m) => m.evento === 'error' && /JSON/.test(m.mensaje || '')).then(
            () => verificar('JSON invalido -> mensaje de error y la conexion sigue abierta', completa.ws.readyState === WebSocket.OPEN),
            () => verificar('JSON invalido -> mensaje de error', false));
        completa.ws.send('x'.repeat(5000));
        await esperar(400);
        verificar('Un mensaje de mas de 4 KB cierra esa conexion (codigo 1009)', completa.cierre === 1009, `codigo ${completa.cierre}`);
        const otra = pestanas.find((p) => p !== victima && p !== completa && p.ws.readyState === WebSocket.OPEN);
        otra.enviar({accion: 'ping'});
        await otra.esperar((m) => m.evento === 'pong').then(
            () => verificar('El servidor sigue atendiendo a las demas pestanas (responde ping)', true),
            () => verificar('El servidor sigue atendiendo a las demas pestanas (responde ping)', false));

        console.log('\n-------------------------------------------------------------------');
        const est = servidorWs.getEstadisticas();
        console.log(`  Servidor: ${est.conexiones} conexiones atendidas | ${est.mensajesEnviados} mensajes enviados | ` +
            `${est.conmutaciones} conmutaciones`);
        console.log('===================================================================');
        if (fallos.length === 0) {
            console.log('  RESULTADO: [OK] CONCURRENCIA VERIFICADA (TAREA #21)');
        } else {
            console.log(`  RESULTADO: [FALLA] ${fallos.length} verificacion(es) fallida(s):`);
            fallos.forEach((f) => console.log(`    - ${f}`));
            process.exitCode = 1;
        }
        console.log('===================================================================');
    } catch (error) {
        console.error('\n[ERROR] Fallo en la prueba:', error.message);
        process.exitCode = 1;
    } finally {
        pestanas.forEach((p) => p.ws.close());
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
