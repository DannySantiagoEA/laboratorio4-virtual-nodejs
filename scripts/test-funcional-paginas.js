/**
 * Pruebas funcionales de las 6 paginas de monitoreo (Tarea #32, HU-06):  npm run test:funcional
 *
 * Contrasta lo que RECIBE cada pagina (ViewChannel0-3, ViewDigital0-1, por el mismo WebSocket y
 * con el mismo mensaje de suscripcion que usan las paginas) frente a:
 *   - MySQL: cada fila recibida (id, tiempo, dato) debe ser identica a la fila de la base.
 *   - El ADC: dato (V) = cuenta_adc x 5 / (2^bits - 1); las digitales solo valen 0 o 1.
 *   - El tiempo: marcas de tiempo distintas entre filas (si muchas filas comparten el mismo
 *     instante, las tramas llegaron en lotes y la grafica "Dato vs Tiempo" se deforma).
 *   - Proteus (modo --guiado): el valor que muestra Proteus en cada canal vs. el de la pagina
 *     y el de MySQL, y el LED de las salidas ToggleDigital0/1.
 *
 * Modos:
 *   npm run test:funcional                    contrasta con lo que haya en MySQL (Proteus + bridge:serial activos)
 *   npm run test:funcional -- --simular       inserta tramas de prueba (sin Proteus) y las borra al terminar
 *   npm run test:funcional -- --guiado        ademas pide los valores que muestra Proteus y confirma los LED
 * Opciones: --seg=S (tiempo de escucha en vivo, 6 por defecto) --url=ws://host:3000 (otro servidor)
 *
 * Si bridge:web esta corriendo se prueba ese servidor real; si no, se levanta uno temporal.
 * Con --guiado deben estar corriendo Proteus y bridge:serial (y la salida no debe estar en uso).
 */

'use strict';

const path = require('path');
const readline = require('readline');
const {WebSocket} = require('ws');
const {query, probarConexion, cerrarPool} = require('../config/db');
const {crearServidorHttp} = require('../bridge-db-web/servidorHttp');
const {ServidorWebSocket} = require('../bridge-db-web/servidorWebSocket');
const {guardarTrama} = require('../bridge-serial-db/repositorioDB');
const {formatearTimestampMySQL} = require('../bridge-serial-db/frameParser');

const WEB_PORT = Number(process.env.WEB_PORT) || 3000;
const PUERTO_TEMPORAL = Number(process.env.WS_TEST_PORT) || 3005;
const CARPETA_PUBLICA = path.resolve(__dirname, '../bridge-db-web/public');
const BITS_ADC = Number(process.env.SERIAL_ADC_BITS) === 10 ? 10 : 8;
const CUENTA_MAX = 2 ** BITS_ADC - 1;
const VREF = Number(process.env.SERIAL_VREF) || 5;
const TOLERANCIA_PROTEUS_V = 0.03; // ~1,5 pasos del ADC de 8 bits (19,6 mV)
const MAX_TIEMPOS_REPETIDOS = 0.05; // hasta 5 % de filas con el mismo instante que la anterior
const LATENCIA_MAX_MS = 1000; // de que la fila se guarda en MySQL a que llega a la pagina

const PAGINAS = [
    {nombre: 'ViewChannel0', tipo: 'analogico', canal: 0, etiqueta: 'CH0'},
    {nombre: 'ViewChannel1', tipo: 'analogico', canal: 1, etiqueta: 'CH1'},
    {nombre: 'ViewChannel2', tipo: 'analogico', canal: 2, etiqueta: 'CH2'},
    {nombre: 'ViewChannel3', tipo: 'analogico', canal: 3, etiqueta: 'CH3'},
    {nombre: 'ViewDigital0', tipo: 'digital', canal: 0, etiqueta: 'D0'},
    {nombre: 'ViewDigital1', tipo: 'digital', canal: 1, etiqueta: 'D1'}
];

const esperar = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function leerOpciones(argv) {
    const op = {simular: false, guiado: false, seg: 6, url: null};
    argv.slice(2).forEach((a) => {
        if (a === '--simular') {
            op.simular = true;
        } else if (a === '--guiado') {
            op.guiado = true;
        } else if (/^--seg=\d+$/.test(a)) {
            op.seg = Number(a.split('=')[1]) || 6;
        } else if (/^--url=ws/.test(a)) {
            op.url = a.slice(6);
        }
    });
    return op;
}

function abrir(url) {
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(url);
        const timer = setTimeout(() => {
            ws.terminate();
            reject(new Error('sin respuesta'));
        }, 1500);
        ws.once('open', () => {
            clearTimeout(timer);
            resolve(ws);
        });
        ws.once('error', (e) => {
            clearTimeout(timer);
            reject(e);
        });
    });
}

/** Se comporta como una pagina: se suscribe y guarda lo que llega. */
async function abrirPagina(url, pagina, limite) {
    const ws = await abrir(url);
    const pg = {pagina, ws, serie: [], vivas: [], salidas: []};
    ws.on('message', (datos) => {
        const m = JSON.parse(String(datos));
        if (m.evento === 'serie') {
            pg.serie = m.muestras;
        } else if (m.evento === 'actualizacion') {
            const recibido = Date.now();
            pg.vivas.push(...m.muestras.map((x) => ({...x, recibido})));
        } else if (m.evento === 'estado_salida' || m.evento === 'confirmacion') {
            pg.salidas.push(m);
        }
    });
    ws.send(JSON.stringify({accion: 'suscribir', tipo: pagina.tipo, canal: pagina.canal, limite}));
    const limiteMs = Date.now() + 4000;
    while (!pg.serie.length && Date.now() < limiteMs && !pg.salidas.length) {
        await esperar(20);
    }
    return pg;
}

async function filasMySQL(pagina, ids) {
    if (ids.length === 0) {
        return new Map();
    }
    const tabla = pagina.tipo === 'analogico' ? 'canales_analogicos' : 'canales_digitales';
    const columnas = pagina.tipo === 'analogico' ? 'valor AS dato, cuenta_adc' : 'valor AS dato';
    const filas = await query(
        `SELECT id, ${columnas}, DATE_FORMAT(tiempo, '%Y-%m-%d %H:%i:%s.%f') AS tiempo FROM ${tabla} ` +
        'WHERE canal = ? AND id BETWEEN ? AND ?', [pagina.canal, Math.min(...ids), Math.max(...ids)]);
    return new Map(filas.map((f) => [Number(f.id), {...f, tiempo: String(f.tiempo).slice(0, 23)}]));
}

/**
 * Lector de lineas con cola: funciona en la terminal y tambien si las respuestas llegan
 * por una tuberia (echo "3.5" | npm run ...), donde readline cierra la entrada de golpe.
 */
function crearPreguntador() {
    const rl = readline.createInterface({input: process.stdin, terminal: false});
    const cola = [];
    let pendiente = null;
    let cerrado = false;
    rl.on('line', (linea) => {
        if (pendiente) {
            const resolver = pendiente;
            pendiente = null;
            resolver(linea);
        } else {
            cola.push(linea);
        }
    });
    rl.on('close', () => {
        cerrado = true;
        if (pendiente) {
            pendiente('');
        }
    });
    return {
        preguntar(texto) {
            process.stdout.write(texto);
            if (cola.length > 0) {
                const linea = cola.shift();
                console.log(linea);
                return Promise.resolve(linea);
            }
            return cerrado ? Promise.resolve('') : new Promise((resolve) => {
                pendiente = resolve;
            });
        },
        cerrar() {
            rl.close();
        }
    };
}

async function main() {
    const op = leerOpciones(process.argv);
    const fallos = [];
    const filasInforme = [];
    console.log('===================================================================');
    console.log('  PRUEBAS FUNCIONALES (TAREA #32): PAGINAS vs MYSQL' + (op.guiado ? ' vs PROTEUS' : '') + '       ');
    console.log('===================================================================');

    let servidorHttp = null;
    let servidorWs = null;
    let previos = null;
    let escritor = null;
    let salidasPrevias = null;
    const paginas = [];
    let rl = null;

    try {
        const info = await probarConexion();
        console.log(`[DB] Conectado a ${info.database} (${info.version}) | ADC de ${BITS_ADC} bits, Vref ${VREF} V`);

        // ---- servidor a probar: el real (bridge:web) o uno temporal ----
        let url = op.url || `ws://localhost:${WEB_PORT}`;
        try {
            (await abrir(url)).close();
            console.log(`[WS] Probando el servidor en ejecucion: ${url}`);
        } catch (_e) {
            servidorHttp = crearServidorHttp({carpetaPublica: CARPETA_PUBLICA});
            servidorWs = new ServidorWebSocket({servidorHttp, periodoMs: 250});
            await new Promise((resolve) => servidorHttp.listen(PUERTO_TEMPORAL, resolve));
            servidorWs.iniciar();
            url = `ws://localhost:${PUERTO_TEMPORAL}`;
            console.log(`[WS] bridge:web no esta corriendo; servidor temporal en ${url}`);
        }

        // ---- datos de entrada ----
        if (op.simular) {
            const maximo = async (t) => Number((await query(`SELECT COALESCE(MAX(id),0) AS m FROM ${t}`))[0].m);
            previos = {a: await maximo('canales_analogicos'), d: await maximo('canales_digitales')};
            let activo = true;
            escritor = {parar: () => { activo = false; }};
            (async () => {
                for (let k = 0; activo; k += 1) {
                    const cuentas = [(k * 5) % (CUENTA_MAX + 1), Math.round(CUENTA_MAX / 2 + (CUENTA_MAX / 2) * Math.sin(k / 8)), (k * 11) % (CUENTA_MAX + 1), Math.round(0.8 * CUENTA_MAX)];
                    await guardarTrama({
                        timestamp: formatearTimestampMySQL(new Date()),
                        analogChannels: cuentas.map((c) => Number(((c * VREF) / CUENTA_MAX).toFixed(3))),
                        analogCounts: cuentas,
                        digitalChannels: [Math.floor(k / 9) % 2, Math.floor(k / 14) % 2]
                    });
                    await esperar(125);
                }
            })();
            console.log('[SIM] Insertando tramas de prueba cada 125 ms (se borran al terminar).');
            await esperar(1500);
        }

        const recientes = await query("SELECT COUNT(*) AS c FROM canales_analogicos WHERE tiempo > NOW(3) - INTERVAL 10 SECOND");
        if (Number(recientes[0].c) === 0) {
            console.log('\n[AVISO] No hay datos de los ultimos 10 s en MySQL: la prueba solo podra revisar lo antiguo.');
            console.log('        Arranca Proteus + "npm run bridge:serial", o usa --simular.');
        }

        // ---- 1. Paginas vs MySQL ----
        console.log(`\n[1/3] Abriendo las 6 paginas y escuchando ${op.seg} s en vivo...`);
        paginas.push(...await Promise.all(PAGINAS.map((p) => abrirPagina(url, p, 50))));
        await esperar(op.seg * 1000);

        console.log('\n  Pagina         filas serie  en vivo  = MySQL  ADC/estado  tiempos repetidos  filas/s  latencia p95  resultado');
        for (const pg of paginas) {
            const todas = [...pg.serie, ...pg.vivas];
            const bd = await filasMySQL(pg.pagina, todas.map((m) => m.id));
            const coincide = todas.filter((m) => {
                const f = bd.get(m.id);
                return f && f.tiempo === m.tiempo && Math.abs(Number(f.dato) - Number(m.dato)) < 0.0005;
            }).length;
            let integridad;
            if (pg.pagina.tipo === 'analogico') {
                integridad = todas.filter((m) => {
                    const f = bd.get(m.id);
                    return f && Math.abs(Number(f.dato) - (Number(f.cuenta_adc) * VREF) / CUENTA_MAX) <= 0.001 && m.dato >= 0 && m.dato <= VREF;
                }).length;
            } else {
                integridad = todas.filter((m) => m.dato === 0 || m.dato === 1).length;
            }
            const repetidos = todas.filter((m, i) => i > 0 && m.tiempo === todas[i - 1].tiempo).length;
            const idsOk = todas.every((m, i) => i === 0 || m.id > todas[i - 1].id);
            const motivos = [];
            if (todas.length === 0) {
                motivos.push('no llego ningun dato');
            }
            if (coincide !== todas.length) {
                motivos.push(`${todas.length - coincide} fila(s) distintas a MySQL`);
            }
            if (integridad !== todas.length) {
                motivos.push(`${todas.length - integridad} fila(s) con dato fuera de rango o que no sale de la cuenta del ADC`);
            }
            if (!idsOk) {
                motivos.push('filas fuera de orden');
            }
            if (repetidos > MAX_TIEMPOS_REPETIDOS * todas.length) {
                motivos.push(`${repetidos} de ${todas.length} filas con el mismo instante que la anterior ` +
                    '(las tramas llegan en lotes: revisa la lectura de COM2 / el keepalive)');
            }
            // Ritmo y latencia de lo que llega en vivo (de MySQL a la pagina)
            const latencias = pg.vivas.map((m) => m.recibido - new Date(m.tiempo.replace(' ', 'T')).getTime()).sort((a, b) => a - b);
            const p95 = latencias.length ? latencias[Math.min(latencias.length - 1, Math.floor(latencias.length * 0.95))] : null;
            const filasPorSeg = pg.vivas.length / op.seg;
            if (p95 !== null && latencias.length >= 3 && p95 > LATENCIA_MAX_MS) {
                motivos.push(`latencia p95 de ${p95} ms (maximo ${LATENCIA_MAX_MS} ms)`);
            }
            const ok = motivos.length === 0;
            if (!ok) {
                fallos.push(`${pg.pagina.nombre}: ${motivos.join('; ')}`);
            }
            filasInforme.push({pg: pg.pagina.nombre, filas: todas.length, coincide});
            console.log(`  ${pg.pagina.nombre.padEnd(14)}${String(pg.serie.length).padStart(10)}${String(pg.vivas.length).padStart(9)}` +
                `${(coincide + '/' + todas.length).padStart(9)}${(integridad + '/' + todas.length).padStart(12)}` +
                `${(repetidos + '/' + todas.length).padStart(19)}${filasPorSeg.toFixed(1).padStart(9)}` +
                `${(p95 === null ? '-' : p95 + ' ms').padStart(14)}  ${ok ? '[OK]' : '[FALLA]'}`);
        }
        console.log('\n  Columnas: "= MySQL" = filas identicas a la base (id, tiempo, dato);');
        console.log(`  "ADC/estado" = V = cuenta x ${VREF} / ${CUENTA_MAX} (analogicas) o valor 0/1 (digitales);`);
        console.log(`  "tiempos repetidos" = filas con el mismo instante que la anterior (maximo ${MAX_TIEMPOS_REPETIDOS * 100} %).`);
        console.log(`  "filas/s" = ritmo de llegada en vivo (con Ts = 100 ms simulados en Proteus al ~80 %: ~8 filas/s por canal);`);
        console.log(`  "latencia p95" = tiempo desde que la fila se guarda hasta que llega a la pagina (maximo ${LATENCIA_MAX_MS} ms).`);

        // ---- 2 y 3. Proteus ----
        if (op.guiado) {
            rl = crearPreguntador();
            console.log('\n[2/3] Contraste con Proteus (deja quietos los potenciometros y switches mientras respondes).');
            console.log('      Escribe el valor que muestra Proteus (voltimetro/sonda) y pulsa Enter.\n');
            const tabla = [];
            for (const pagina of PAGINAS) {
                const respuesta = (await rl.preguntar(`  ${pagina.etiqueta} en Proteus (${pagina.tipo === 'analogico' ? 'V' : '0/1'}): `)).trim().replace(',', '.');
                const proteus = Number(respuesta);
                const pg = await abrirPagina(url, pagina, 1);
                paginas.push(pg);
                const enPagina = pg.serie.length ? Number(pg.serie[pg.serie.length - 1].dato) : NaN;
                const tabla2 = pagina.tipo === 'analogico' ? 'canales_analogicos' : 'canales_digitales';
                const enDb = Number((await query(`SELECT valor FROM ${tabla2} WHERE canal = ? ORDER BY id DESC LIMIT 1`, [pagina.canal]))[0]?.valor);
                const tol = pagina.tipo === 'analogico' ? TOLERANCIA_PROTEUS_V : 0;
                const ok = respuesta !== '' && Number.isFinite(proteus) && Math.abs(proteus - enPagina) <= tol && Math.abs(enDb - enPagina) <= tol + 0.0005;
                if (!ok) {
                    fallos.push(`${pagina.etiqueta}: Proteus ${respuesta} / pagina ${enPagina} / MySQL ${enDb}`);
                }
                tabla.push({etiqueta: pagina.etiqueta, proteus: respuesta, pagina: enPagina, db: enDb, ok});
            }
            console.log('\n  Canal   Proteus   Pagina   MySQL   Diferencia   resultado');
            tabla.forEach((f) => {
                const dif = Math.abs(Number(f.proteus) - f.pagina);
                console.log(`  ${f.etiqueta.padEnd(8)}${String(f.proteus).padStart(7)}${String(f.pagina).padStart(9)}${String(f.db).padStart(8)}` +
                    `${(Number.isFinite(dif) ? dif.toFixed(3) : '-').padStart(13)}   ${f.ok ? '[OK]' : '[FALLA]'}`);
            });
            console.log(`  (tolerancia analogica: ${TOLERANCIA_PROTEUS_V} V; digitales: igualdad exacta)`);

            console.log('\n[3/3] Salidas ToggleDigital0/1 -> LED en Proteus (requiere bridge:serial corriendo).');
            salidasPrevias = await query('SELECT canal, estado FROM salidas_digitales WHERE canal IN (0, 1)');
            for (const canal of [0, 1]) {
                const ctl = await abrirPagina(url, {tipo: 'salida', canal}, 5);
                paginas.push(ctl);
                for (const estado of [1, 0]) {
                    ctl.ws.send(JSON.stringify({accion: 'establecer', canal, estado, idSolicitud: `f-${canal}-${estado}`}));
                    await esperar(1500); // el puente serial consulta cada ~200 ms
                    const r = (await rl.preguntar(`  Salida ${canal} puesta en ${estado ? 'ENCENDIDA' : 'APAGADA'}. El LED de Proteus coincide? (s/n): `)).trim().toLowerCase();
                    const confirmada = ctl.salidas.some((m) => m.evento === 'confirmacion' && m.idSolicitud === `f-${canal}-${estado}` && m.ok);
                    const enDb = Number((await query('SELECT estado FROM salidas_digitales WHERE canal = ?', [canal]))[0].estado);
                    const ok = r.startsWith('s') && confirmada && enDb === estado;
                    console.log(`    -> confirmacion web: ${confirmada ? 'si' : 'NO'} | MySQL: ${enDb} | LED: ${r.startsWith('s') ? 'ok' : 'NO'}   ${ok ? '[OK]' : '[FALLA]'}`);
                    if (!ok) {
                        fallos.push(`Salida ${canal} -> ${estado}`);
                    }
                }
            }
        }

        console.log('\n===================================================================');
        if (fallos.length === 0) {
            console.log('  RESULTADO: [OK] PAGINAS CONSISTENTES CON MYSQL' + (op.guiado ? ' Y CON PROTEUS' : '') + ' (TAREA #32)');
        } else {
            console.log(`  RESULTADO: [FALLA] ${fallos.length} verificacion(es) fallida(s):`);
            fallos.forEach((f) => console.log('    - ' + f));
            process.exitCode = 1;
        }
        console.log('===================================================================');
    } catch (error) {
        console.error('\n[ERROR] Fallo en la prueba:', error.message);
        process.exitCode = 1;
    } finally {
        if (rl) {
            rl.cerrar();
        }
        if (escritor) {
            escritor.parar();
            await esperar(400);
        }
        paginas.forEach((p) => p.ws.close());
        if (servidorWs) {
            await servidorWs.detener();
            servidorHttp.close();
        }
        try {
            if (previos) {
                await query('DELETE FROM canales_analogicos WHERE id > ?', [previos.a]);
                await query('DELETE FROM canales_digitales WHERE id > ?', [previos.d]);
            }
            if (salidasPrevias) {
                for (const s of salidasPrevias) {
                    await query('UPDATE salidas_digitales SET estado = ? WHERE canal = ?', [s.estado, s.canal]);
                }
            }
        } catch (errorLimpieza) {
            console.warn('[AVISO] No se pudo completar la limpieza:', errorLimpieza.message);
        }
        await cerrarPool();
    }
}

main();
