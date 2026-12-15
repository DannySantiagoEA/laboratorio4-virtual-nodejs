/**
 * Diagnostico de lectura de COM2 en Node (serialport) - Tarea #4 (HU-01).
 *
 * Problema: las tramas llegan a Node en lotes de ~5 s aunque el par virtual COM1<->COM2
 * entrega continuo (se comprobo con .NET/PowerShell). Este script abre el puerto SIN el
 * SerialManager ni el parser y registra cada evento 'data' (hora y bytes) con distintas
 * formas de abrir/leer el puerto, para ver cual llega cada ~100 ms y cual en lotes.
 *
 * Como usarlo (Proteus CERRADO, emisor en otra terminal):
 *   Terminal 1:  node scripts/emisor-prueba.js 70 100
 *   Terminal 2:  node scripts/diag-lectura.js            (4 pruebas x 10 s, ~45 s)
 *
 * Uso:
 *   node scripts/diag-lectura.js [puerto=SERIAL_PORT|COM2] [seg_por_prueba=10] [opciones]
 * Opciones:
 *   --solo=base,sondeo     ejecutar solo esas pruebas (nombres abajo)
 *   --sp=C:\ruta\node_modules   usar otra instalacion de serialport (p. ej. la v13 en una
 *                               carpeta temporal) en lugar de la del proyecto
 *   --baud=9600            velocidad (por defecto SERIAL_BAUDRATE o 9600)
 *
 * Pruebas:
 *   base          SerialPort con opciones por defecto (lo que hace el proyecto)
 *   sin-dtr-rts   hupcl:false y DTR/RTS en bajo
 *   sondeo        como base + consulta de lineas de modem (port.get) cada 100 ms
 *   hwm-pequeno   como base con highWaterMark de 16 bytes
 *   sondeo-20     como base + port.get() cada 20 ms   (solo con --solo=)
 *   sondeo-500    como base + port.get() cada 500 ms  (solo con --solo=)
 *   --solo respeta el orden y permite repetir: --solo=base,sondeo-500,sondeo-20,base
 *
 * Resultado: por prueba, numero de eventos, bytes, mediana del intervalo entre eventos, mayor
 * pausa, y el veredicto CONTINUO / EN LOTES. Solo lee: no toca MySQL ni escribe en el puerto.
 */

'use strict';

const path = require('path');
const {performance} = require('perf_hooks');

try {
    require('dotenv').config({path: path.resolve(__dirname, '../.env')});
} catch (e) {
    // dotenv es opcional aqui: solo se usa para leer SERIAL_PORT / SERIAL_BAUDRATE
}

const TRAMA_BYTES = 12;
const UMBRAL_PAUSA_S = 2;      // una pausa mayor que esto = entrega por lotes
const MUESTRAS_IMPRESAS = 6;   // eventos que se imprimen por prueba

/** @returns {{puerto:string, seg:number, solo:?string[], sp:?string, baud:number}} */
function leerArgumentos(argv) {
    const pos = [];
    const opc = {};
    argv.slice(2).forEach((a) => {
        const m = /^--([a-z]+)=(.*)$/.exec(a);
        if (m) {
            opc[m[1]] = m[2];
        } else {
            pos.push(a);
        }
    });
    return {
        puerto: pos[0] || process.env.SERIAL_PORT || 'COM2',
        seg: Number(pos[1]) > 0 ? Number(pos[1]) : 10,
        solo: opc.solo ? opc.solo.split(',').map((s) => s.trim()) : null,
        sp: opc.sp || null,
        baud: Number(opc.baud) || Number(process.env.SERIAL_BAUDRATE) || 9600
    };
}

function cargarSerialPort(rutaExtra) {
    if (rutaExtra) {
        const ubicacion = require.resolve('serialport', {paths: [rutaExtra, path.dirname(rutaExtra)]});
        return {SerialPort: require(ubicacion).SerialPort, origen: ubicacion};
    }
    return {SerialPort: require('serialport').SerialPort, origen: require.resolve('serialport')};
}

function versionDe(ubicacionPaquete) {
    try {
        let dir = path.dirname(ubicacionPaquete);
        for (let i = 0; i < 6; i += 1) {
            const pj = path.join(dir, 'package.json');
            try {
                const j = require(pj);
                if (j.name === 'serialport') {
                    return j.version;
                }
            } catch (e) {
                // sigue subiendo
            }
            dir = path.dirname(dir);
        }
    } catch (e) {
        // ignorar
    }
    return '?';
}

/**
 * Resume una lista de eventos [{t (s), n (bytes)}].
 * @param {{t:number,n:number}[]} eventos
 * @param {number} duracionS
 */
function resumir(eventos, duracionS) {
    const bytes = eventos.reduce((s, e) => s + e.n, 0);
    const intervalos = [];
    for (let i = 1; i < eventos.length; i += 1) {
        intervalos.push(eventos[i].t - eventos[i - 1].t);
    }
    const orden = intervalos.slice().sort((a, b) => a - b);
    const mediana = orden.length ? orden[Math.floor(orden.length / 2)] : null;
    const primero = eventos.length ? eventos[0].t : null;
    const finales = eventos.length ? duracionS - eventos[eventos.length - 1].t : duracionS;
    const mayorPausa = Math.max(0, ...intervalos, primero === null ? duracionS : primero, finales);
    const tam = eventos.map((e) => e.n).sort((a, b) => a - b);
    const tamMediano = tam.length ? tam[Math.floor(tam.length / 2)] : 0;
    let veredicto;
    if (eventos.length === 0) {
        veredicto = 'SIN DATOS';
    } else if (mayorPausa > UMBRAL_PAUSA_S) {
        veredicto = 'EN LOTES';
    } else {
        veredicto = 'CONTINUO';
    }
    return {
        eventos: eventos.length,
        bytes,
        tramasEquiv: bytes / TRAMA_BYTES,
        medianaMs: mediana === null ? null : mediana * 1000,
        primerEventoS: primero,
        mayorPausaS: mayorPausa,
        tamMedianoBytes: tamMediano,
        veredicto
    };
}

/**
 * Ejecuta una prueba: abre el puerto, escucha seg segundos y cierra.
 * @returns {Promise<{nombre:string, error:?string, resumen:?object}>}
 */
function ejecutarPrueba(def, SerialPort, cfg) {
    return new Promise((resolve) => {
        const eventos = [];
        let t0 = null;
        let port = null;
        let sondeo = null;
        let terminado = false;

        const terminar = (error) => {
            if (terminado) {
                return;
            }
            terminado = true;
            if (sondeo) {
                clearInterval(sondeo);
            }
            const dur = t0 === null ? 0 : (performance.now() - t0) / 1000;
            const cerrar = () => {
                setTimeout(() => resolve({
                    nombre: def.etiqueta || def.nombre,
                    error: error || null,
                    resumen: error ? null : resumir(eventos, dur)
                }), 600);
            };
            if (port && port.isOpen) {
                port.close(() => cerrar());
            } else {
                cerrar();
            }
        };

        try {
            port = new SerialPort(Object.assign({
                path: cfg.puerto,
                baudRate: cfg.baud,
                autoOpen: false
            }, def.opciones || {}));
        } catch (e) {
            terminar(e.message);
            return;
        }

        port.on('error', (e) => terminar(e.message));
        port.on('data', (chunk) => {
            if (t0 === null) {
                return;
            }
            const t = (performance.now() - t0) / 1000;
            eventos.push({t, n: chunk.length});
            if (eventos.length <= MUESTRAS_IMPRESAS) {
                console.log('    t=' + t.toFixed(3) + ' s  +' + chunk.length + ' bytes');
            }
        });

        port.open((err) => {
            if (err) {
                terminar(err.message);
                return;
            }
            t0 = performance.now();
            if (def.despuesDeAbrir) {
                def.despuesDeAbrir(port, (h) => {
                    sondeo = h;
                });
            }
            setTimeout(() => terminar(null), cfg.seg * 1000);
        });
    });
}

/**
 * Devuelve un 'despuesDeAbrir' que consulta las lineas de modem cada ms milisegundos.
 * @param {number} ms
 */
function sondearCada(ms) {
    return (port, guardar) => {
        guardar(setInterval(() => {
            port.get(() => {});
        }, ms));
    };
}

const PRUEBAS = [
    {
        nombre: 'base',
        descripcion: 'opciones por defecto (como el proyecto)'
    },
    {
        nombre: 'sin-dtr-rts',
        descripcion: 'hupcl:false y DTR/RTS en bajo',
        opciones: {hupcl: false, rtscts: false},
        despuesDeAbrir: (port) => {
            port.set({dtr: false, rts: false}, () => {});
        }
    },
    {
        nombre: 'sondeo',
        descripcion: 'base + port.get() (lineas de modem) cada 100 ms',
        despuesDeAbrir: sondearCada(100)
    },
    {
        nombre: 'sondeo-20',
        extra: true,
        descripcion: 'base + port.get() cada 20 ms',
        despuesDeAbrir: sondearCada(20)
    },
    {
        nombre: 'sondeo-500',
        extra: true,
        descripcion: 'base + port.get() cada 500 ms (si llega en bloques de ~500 ms, el sondeo es lo que "despierta" la lectura)',
        despuesDeAbrir: sondearCada(500)
    },
    {
        nombre: 'hwm-pequeno',
        descripcion: 'base con highWaterMark de 16 bytes',
        opciones: {highWaterMark: 16}
    }
];

function formatoMs(v) {
    return v === null ? '-' : v.toFixed(0) + ' ms';
}

async function main() {
    const cfg = leerArgumentos(process.argv);
    const {SerialPort, origen} = cargarSerialPort(cfg.sp);

    console.log('==============================================================');
    console.log(' Diagnostico de lectura serie (Tarea #4)');
    console.log('==============================================================');
    console.log(' Node        : ' + process.version + ' (' + process.platform + ' ' + process.arch + ')');
    console.log(' serialport  : v' + versionDe(origen));
    console.log(' Puerto      : ' + cfg.puerto + ' a ' + cfg.baud + ' baudios');
    console.log(' Duracion    : ' + cfg.seg + ' s por prueba');
    console.log(' Requiere el emisor (emisor-prueba.js) o Proteus enviando por el otro puerto.');
    console.log('');

    const nombres = PRUEBAS.map((p) => p.nombre);
    const pedidas = cfg.solo || PRUEBAS.filter((p) => !p.extra).map((p) => p.nombre);
    const desconocidas = pedidas.filter((n) => nombres.indexOf(n) < 0);
    if (desconocidas.length > 0 || pedidas.length === 0) {
        console.error('Prueba(s) desconocida(s): ' + desconocidas.join(', ') + '. Nombres validos: ' + nombres.join(', '));
        process.exit(2);
    }
    // --solo respeta el orden dado y permite repetir una prueba (p. ej. base,sondeo,base)
    const lista = pedidas.map((n, i) => {
        const def = PRUEBAS.find((p) => p.nombre === n);
        const repetida = pedidas.filter((x) => x === n).length > 1;
        return Object.assign({}, def, {etiqueta: repetida ? n + ' #' + (pedidas.slice(0, i + 1).filter((x) => x === n).length) : n});
    });

    const resultados = [];
    for (const def of lista) {
        console.log('> Prueba "' + def.etiqueta + '": ' + def.descripcion);
        // eslint-disable-next-line no-await-in-loop
        const r = await ejecutarPrueba(def, SerialPort, cfg);
        if (r.error) {
            console.log('    ERROR: ' + r.error);
        } else {
            const s = r.resumen;
            console.log('    => ' + s.eventos + ' eventos, ' + s.bytes + ' bytes (' + s.tramasEquiv.toFixed(1) +
                ' tramas), mayor pausa ' + s.mayorPausaS.toFixed(2) + ' s: ' + s.veredicto);
        }
        resultados.push(r);
        console.log('');
    }

    console.log('--------------------------------------------------------------');
    console.log(' RESUMEN');
    console.log('--------------------------------------------------------------');
    console.log(' prueba         eventos  bytes/evento  mediana    1er evento  mayor pausa  veredicto');
    resultados.forEach((r) => {
        if (r.error) {
            console.log(' ' + r.nombre.padEnd(14) + ' ERROR: ' + r.error);
            return;
        }
        const s = r.resumen;
        console.log(' ' + r.nombre.padEnd(14) + String(s.eventos).padStart(7) + String(s.tamMedianoBytes).padStart(14) +
            formatoMs(s.medianaMs).padStart(10) +
            (s.primerEventoS === null ? '-' : s.primerEventoS.toFixed(2) + ' s').padStart(13) +
            (s.mayorPausaS.toFixed(2) + ' s').padStart(13) + '  ' + s.veredicto);
    });
    console.log('');

    const ok = resultados.filter((r) => !r.error && r.resumen.veredicto === 'CONTINUO');
    const lotes = resultados.filter((r) => !r.error && r.resumen.veredicto === 'EN LOTES');
    const sinDatos = resultados.filter((r) => !r.error && r.resumen.veredicto === 'SIN DATOS');
    if (sinDatos.length === resultados.length) {
        console.log(' No llego nada: Esta corriendo el emisor en el otro puerto? (COM1 libre, Proteus cerrado)');
    } else if (lotes.length === resultados.length) {
        console.log(' Todas las pruebas llegan EN LOTES: el retraso es de la lectura de Node sobre este');
        console.log(' driver virtual (no de Proteus ni del proyecto). Siguiente paso: probar serialport v13');
        console.log(' (--sp=) y, si sigue igual, cambiar el par virtual (com0com) o leer por otra via.');
    } else if (ok.length > 0 && lotes.length > 0) {
        console.log(' Hay una configuracion que funciona: ' + ok.map((r) => r.nombre).join(', ') + '.');
        console.log(' Ese es el ajuste a aplicar en serialManager.js.');
    } else if (ok.length === resultados.length) {
        console.log(' Todas llegan CONTINUO en esta corrida: el problema no se reproduce con lectura cruda.');
        console.log(' Entonces la causa esta en SerialManager/parser: repetir validar-ts.js y avisar.');
    }
    process.exit(0);
}

if (require.main === module) {
    main().catch((e) => {
        console.error('Fallo inesperado: ' + e.message);
        process.exit(2);
    });
}

module.exports = {resumir, leerArgumentos};
