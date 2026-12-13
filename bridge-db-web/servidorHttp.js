/**
 * Servidor HTTP de archivos estaticos del Puente 2 (bridge-db-web).
 * Tarea #26 (HU-05): la ruta por defecto "/" entrega public/index.html.
 * Tarea #18 (HU-05): sirve el portal y las 8 paginas HTML estaticas
 *   (ViewChannel0..3, ViewDigital0..1, ToggleDigital0..1), tambien sin
 *   escribir la extension: /ViewChannel0 entrega ViewChannel0.html.
 */

const http = require('http');
const fs = require('fs/promises');
const path = require('path');

/**
 * Las 8 paginas que pide la guia ademas del portal (index.html).
 */
const PAGINAS_LABORATORIO = [
    'ViewChannel0.html', 'ViewChannel1.html', 'ViewChannel2.html', 'ViewChannel3.html',
    'ViewDigital0.html', 'ViewDigital1.html',
    'ToggleDigital0.html', 'ToggleDigital1.html'
];

const TIPOS_MIME = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
    '.txt': 'text/plain; charset=utf-8'
};

function escaparHtml(texto) {
    return String(texto).replace(
            /[&<>"']/g,
            (c) => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c])
    );
}

function responderError(res, codigo, mensaje) {
    const cuerpo =
            `<!DOCTYPE html><html lang="es"><head><meta charset="utf-8"><title>${codigo}</title></head>` +
            `<body><h1>${codigo}</h1><p>${mensaje}</p><p><a href="/">Volver al inicio</a></p></body></html>`;
    res.writeHead(codigo, {
        'Content-Type': TIPOS_MIME['.html'],
        'Content-Length': Buffer.byteLength(cuerpo)
    });
    res.end(cuerpo);
}

/**
 * Tarea #18: lee el archivo pedido; si no existe y la ruta no tiene
 * extension (ej. /ToggleDigital0), intenta con ".html".
 *
 * @param {string} archivo Ruta absoluta ya validada dentro de public/.
 * @returns {Promise<{ruta: string, contenido: Buffer}>}
 */
async function leerConRespaldoHtml(archivo) {
    try {
        return {ruta: archivo, contenido: await fs.readFile(archivo)};
    } catch (error) {
        if (error.code === 'ENOENT' && path.extname(archivo) === '') {
            const conHtml = archivo + '.html';
            return {ruta: conHtml, contenido: await fs.readFile(conHtml)};
        }
        throw error;
    }
}

/**
 * Tarea #18: revisa que el portal y las 8 paginas existan en la carpeta publica.
 *
 * @param {string} carpetaPublica
 * @returns {Promise<string[]>} Nombres de las paginas que faltan (vacio si estan todas).
 */
async function verificarPaginas(carpetaPublica) {
    const faltantes = [];
    for (const pagina of ['index.html', ...PAGINAS_LABORATORIO]) {
        try {
            await fs.access(path.join(carpetaPublica, pagina));
        } catch (_error) {
            faltantes.push(pagina);
        }
    }
    return faltantes;
}

function crearServidorHttp( { carpetaPublica, paginaPorDefecto = 'index.html' }) {
    const raiz = path.resolve(carpetaPublica);

    return http.createServer(async (req, res) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
            res.setHeader('Allow', 'GET, HEAD');
            return responderError(res, 405, 'Metodo no permitido.');
        }

        let ruta;
        try {
            ruta = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
        } catch (_error) {
            return responderError(res, 400, 'Ruta invalida.');
        }

        if (ruta.endsWith('/')) {
            ruta += paginaPorDefecto;
        }

        const archivo = path.resolve(raiz, '.' + ruta);
        if (!archivo.startsWith(raiz + path.sep)) {
            return responderError(res, 403, 'Acceso denegado.');
        }

        try {
            const datos = await leerConRespaldoHtml(archivo);
            const tipo =
                    TIPOS_MIME[path.extname(datos.ruta).toLowerCase()] || 'application/octet-stream';
            res.writeHead(200, {
                'Content-Type': tipo,
                'Content-Length': datos.contenido.length,
                'Cache-Control': 'no-cache',
                'X-Content-Type-Options': 'nosniff'
            });
            res.end(req.method === 'HEAD' ? undefined : datos.contenido);
        } catch (error) {
            if (error.code === 'ENOENT' || error.code === 'EISDIR') {
                return responderError(res, 404, `No existe la pagina ${escaparHtml(ruta)}.`);
            }
            console.error(`[BRIDGE-WEB][HTTP] Error leyendo ${archivo}:`, error.message);
            return responderError(res, 500, 'Error interno del servidor.');
        }
    });
}

module.exports = {
    crearServidorHttp,
    verificarPaginas,
    PAGINAS_LABORATORIO,
    TIPOS_MIME
};