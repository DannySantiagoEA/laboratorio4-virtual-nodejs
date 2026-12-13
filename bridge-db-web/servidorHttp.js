/**
 * Servidor HTTP de archivos estaticos del Puente 2 (bridge-db-web).
 * Tarea #26 (HU-05): la ruta por defecto "/" entrega public/index.html.
 */

const http = require('http');
const fs = require('fs/promises');
const path = require('path');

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
            const datos = await fs.readFile(archivo);
            const tipo =
                    TIPOS_MIME[path.extname(archivo).toLowerCase()] || 'application/octet-stream';
            res.writeHead(200, {
                'Content-Type': tipo,
                'Content-Length': datos.length,
                'Cache-Control': 'no-cache'
            });
            res.end(req.method === 'HEAD' ? undefined : datos);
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
    TIPOS_MIME
};
