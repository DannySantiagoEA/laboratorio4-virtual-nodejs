/**
 * Servidor HTTP de archivos estaticos del Puente 2 (bridge-db-web).
 *
 * Tarea #26 (HU-04): la ruta por defecto "/" entrega public/index.html, la
 * pagina que reune los enlaces a ViewChannel0..3, ViewDigital0..1 y
 * ToggleDigital0..1. Cualquier otro archivo de public/ se sirve por su nombre
 * (ej. /ViewChannel0.html, /css/estilos.css, /js/cliente-ws.js).
 *
 * Solo usa el modulo http de Node.js (sin Express). El servidor que retorna
 * crearServidorHttp() sirve tambien para montar el WebSocketServer de 'ws':
 *     new WebSocketServer({ server })
 *
 */

const http = require('http');
const fs = require('fs/promises');
const path = require('path');

/**
 * Tipo de contenido segun la extension del archivo.
 */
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

/**
 * Escapa los caracteres especiales de HTML para mostrar texto del usuario
 * (como la ruta pedida) sin que se interprete como codigo.
 *
 * @param {string} texto
 * @returns {string}
 */
function escaparHtml(texto) {
    return String(texto).replace(/[&<>"']/g, (c) => (
        {'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
}

/**
 * Envia una respuesta de error corta en HTML.
 *
 * @param {http.ServerResponse} res
 * @param {number} codigo Codigo HTTP (400, 403, 404, 405, 500).
 * @param {string} mensaje Texto para el usuario.
 */
function responderError(res, codigo, mensaje) {
    const cuerpo = `<!DOCTYPE html><html lang="es"><head><meta charset="utf-8"><title>${codigo}</title></head>` +
            `<body><h1>${codigo}</h1><p>${mensaje}</p><p><a href="/">Volver al inicio</a></p></body></html>`;
    res.writeHead(codigo, {'Content-Type': TIPOS_MIME['.html'], 'Content-Length': Buffer.byteLength(cuerpo)});
    res.end(cuerpo);
}

/**
 * Crea el servidor HTTP que sirve la carpeta publica.
 *
 * @param {Object} opciones
 * @param {string} opciones.carpetaPublica Carpeta con los .html, .css y .js.
 * @param {string} [opciones.paginaPorDefecto='index.html'] Archivo que se entrega en "/".
 * @returns {http.Server} Servidor sin iniciar (llamar a listen()).
 */
function crearServidorHttp({carpetaPublica, paginaPorDefecto = 'index.html'}) {
    const raiz = path.resolve(carpetaPublica);

    return http.createServer(async (req, res) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
            res.setHeader('Allow', 'GET, HEAD');
            return responderError(res, 405, 'Metodo no permitido.');
        }

        // 1. Ruta pedida, sin parametros (?a=1) y con %20 etc. decodificados
        let ruta;
        try {
            ruta = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
        } catch (error) {
            return responderError(res, 400, 'Ruta invalida.');
        }

        // 2. Tarea #26: "/" (o cualquier carpeta) entrega index.html
        if (ruta.endsWith('/')) {
            ruta += paginaPorDefecto;
        }

        // 3. Seguridad: el archivo debe quedar dentro de public/ (bloquea /../../.env)
        const archivo = path.resolve(raiz, '.' + ruta);
        if (!archivo.startsWith(raiz + path.sep)) {
            return responderError(res, 403, 'Acceso denegado.');
        }

        // 4. Leer y enviar el archivo
        try {
            const datos = await fs.readFile(archivo);
            const tipo = TIPOS_MIME[path.extname(archivo).toLowerCase()] || 'application/octet-stream';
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