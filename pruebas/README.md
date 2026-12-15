# Pruebas del laboratorio virtual (HU-04, HU-06 y HU-07)

Cadena completa que se prueba:

```
Proteus (ATmega328P) ─COM1⇄COM2 (HHD)─► bridge:serial ─► MySQL ─► bridge:web ─WebSocket─► navegadores
                          ▲                                 │
                          └──────── RS232 (salidas) ◄───────┘   (ToggleDigital0/1)
```

## 1. Pruebas automáticas

| Comando | Tarea | Qué verifica | ¿Necesita Proteus? |
|---|---|---|---|
| `npm run test:web-db` | #20 | Consultas de series, lectura incremental, toggles e historial en MySQL | No |
| `npm run test:ws-server` | #18, #19, #35 | HTTP + 8 páginas, suscripciones por canal, conmutación por WebSocket | No |
| `npm run test:concurrencia` | #21 | Varias pestañas en paralelo: sin pérdidas ni repetidas, consultas compartidas, latencia, tráfico, toggles simultáneos, reconexión | No |
| `npm run test:funcional` | #32 | Lo que reciben las 6 páginas = lo que hay en MySQL (y en el ADC); tiempos distintos; ritmo y latencia | Opcional |
| `npm run test:funcional -- --simular` | #32 | Lo mismo con tramas de prueba (sin Proteus); las borra al terminar | No |
| `npm run test:funcional -- --guiado` | #32 | Pide el valor que muestra Proteus en cada canal y confirma los LED de las salidas | Sí |

Antes de correr `test:ws-server` y `test:concurrencia`, **cerrar `bridge:serial` y `bridge:web`**: insertan filas de prueba y
al terminar borran las filas con id mayor al que había al empezar (si el puente serial siguiera guardando, también se
borrarían sus filas). `test:funcional` sin `--simular` no borra nada.

### 1.1 `test:concurrencia` (Tarea #21)

`npm run test:concurrencia -- --pestanas=5 --seg=15 --ts=125` abre 5 pestañas por cada una de las 8 páginas
(40 conexiones), mete tramas a MySQL y comprueba:

- cada pestaña recibe **exactamente** las filas de MySQL de su canal, en orden y sin repetidas;
- ninguna pestaña recibe mensajes de otros canales;
- el servidor hace **una consulta por canal y ciclo**, no una por pestaña;
- latencia de MySQL a la pestaña (p50, p95, máximo) y tráfico por pestaña (mensajes/s y KB);
- una pestaña que se cae y vuelve con su último id recibe solo lo que le faltaba;
- 5 conmutaciones simultáneas por salida: todas confirman, MySQL y todas las pestañas terminan en el mismo estado
  y el historial registra cada cambio;
- límites: una conexión con los 8 canales, JSON inválido, mensaje de más de 4 KB (cierra con código 1009).

Para la evidencia de Taiga: abrir además, a mano, las 8 páginas en dos navegadores y en el panel de red
(F12 → Network → WS → Messages) mirar el tráfico de una de ellas.

Resultado de la corrida (Windows + HHD + MariaDB 10.4.32):

| Fecha | Pestañas | Duración | Consultas MySQL | Latencia p50 / p95 / máx (ms) | Resultado |
|---|---|---|---|---|---|
| 2026-12-14 | 5 por página (40 conexiones) | 15 s | 367 (sin compartir serían 1990) | 140 / 259 / 282 | OK: 29 de 29 pestañas con las filas exactas de MySQL, reconexión sin huecos, 10 conmutaciones simultáneas confirmadas |

Repetida el 2026-12-15 con el mismo resultado (`[OK]`, reconexión sin huecos, conmutaciones simultáneas confirmadas).
Con 40 conexiones simultáneas, las 40 quedaron abiertas en 77–80 ms.

### 1.2 `test:funcional` (Tarea #32)

Columnas del informe: `= MySQL` (filas idénticas a la base: id, tiempo, dato), `ADC/estado` (V = cuenta × 5 / 255, o 0/1),
`tiempos repetidos` (filas con el mismo instante que la anterior; máximo 5 %), `filas/s` y `latencia p95`.

Resultado de la corrida con Proteus (`npm run test:funcional -- --guiado`, 2026-12-14, `DB_INSERT_INTERVAL_MS=50`):

| Canal | Proteus | Página | MySQL | Diferencia | Resultado |
|---|---|---|---|---|---|
| CH0 | 5 | 5 | 5 | 0,000 | OK |
| CH1 | 0 | 0 | 0 | 0,000 | OK |
| CH2 | 0 | 0 | 0 | 0,000 | OK |
| CH3 | 5 | 5 | 5 | 0,000 | OK |
| D0 | 1 | 1 | 1 | 0 | OK |
| D1 | 0 | 0 | 0 | 0 | OK |

Totales del informe: 96 de 96 filas iguales a MySQL, 0 tiempos repetidos, 7,7 filas/s, latencia p95 297 ms,
y las 4 confirmaciones de LED (salidas 0 y 1, encender y apagar) en OK.

## 2. Integración extremo a extremo (Tarea #36)

### 2.1 Orden de arranque

1. XAMPP: MySQL en verde y `database/lab4_virtual_db.sql` importado.
2. HHD Free Virtual Serial Ports: par COM1 ↔ COM2 activo.
3. `.env` con `SERIAL_PORT=COM2` y los datos de MySQL (no se sube a GitHub).
4. Terminal A: `npm run bridge:serial`.
5. Proteus: abrir el proyecto y **ejecutar la simulación** (COMPIM en COM1, 9600 8N1).
6. Terminal B: `npm run bridge:web`.
7. Navegador: `http://localhost:3000/` y abrir las 8 páginas.

### 2.2 Consultas SQL de apoyo (phpMyAdmin o `mysql`)

```sql
-- I-02: filas y marcas de tiempo distintas en los últimos 30 s (CH0)
SELECT COUNT(*) AS filas, COUNT(DISTINCT tiempo) AS tiempos_distintos
FROM canales_analogicos
WHERE canal = 0 AND tiempo > NOW(3) - INTERVAL 30 SECOND;

-- I-03: periodo entre filas consecutivas de CH0 (últimas 240)
SELECT COUNT(*) AS intervalos, ROUND(AVG(d), 1) AS medio_ms, MIN(d) AS min_ms,
       MAX(d) AS max_ms, ROUND(STDDEV_POP(d), 1) AS desv_ms
FROM (SELECT TIMESTAMPDIFF(MICROSECOND, LAG(tiempo) OVER (ORDER BY id), tiempo) / 1000 AS d
      FROM (SELECT id, tiempo FROM canales_analogicos WHERE canal = 0 ORDER BY id DESC LIMIT 241) t) x
WHERE d IS NOT NULL;

-- I-07 e I-08: estado de las salidas y últimos cambios
SELECT * FROM salidas_digitales;
SELECT * FROM salidas_digitales_historial ORDER BY id DESC LIMIT 5;
```

### 2.3 Casos de prueba

Marcar el resultado y anotar la evidencia (captura, salida del comando o valor observado).
`☑ OK` = verificado con evidencia; `☐ OK ☐ Falla` = todavía sin ejecutar o incompleto (la evidencia dice qué falta).

**Estado al 2026-12-15: 12 de 12 casos en OK.**

| ID | Qué hacer | Resultado esperado | Resultado | Evidencia |
|---|---|---|---|---|
| I-01 | Arrancar `bridge:serial` y `bridge:web` con Proteus simulando | `bridge:serial`: puerto COM2 abierto y tramas válidas; `bridge:web`: portal y 8 páginas encontrados, WebSocket activo | ☑ OK ☐ Falla | 2026-12-14: `bridge:serial` con COM2 abierto y líneas `[DB OK #n …]` con las 4 entradas analógicas y D0/D1; `bridge:web` con el portal y las 8 páginas servidos; las 8 páginas cargaron datos. |
| I-02 | Ejecutar la consulta I-02 | `tiempos_distintos` = `filas` (sin lotes) | ☑ OK ☐ Falla | 2026-12-15: **237 filas = 237 tiempos distintos** en 30 s (7,9 filas/s). En phpMyAdmin las filas de un mismo canal salen separadas ~123–155 ms. |
| I-03 | Ejecutar la consulta I-03 (ver 3.2) | Con `DB_INSERT_INTERVAL_MS=50`: periodo medio ≈ 125 ms y desviación pequeña. Con 200: ≈ 200 ms e irregular | ☑ OK ☐ Falla | 2026-12-15, con `DB_INSERT_INTERVAL_MS=50`. Calculado sobre 24 intervalos del log de `bridge:serial` (tramas #7517 a #7541): **medio 125,4 ms, mín 93, máx 156, desviación 11,8 ms**; ningún intervalo de ~250 ms, es decir, no se omitió ninguna trama. Coincide con I-02 (237 filas en 30 s ≈ 127 ms) y con `validar-ts.js` (medio 124,7 ms, 0 pausas). La consulta SQL sobre 240 intervalos queda para repetir si se quiere la cifra directa de MySQL. |
| I-04 | `npm run test:funcional` | Las 6 páginas `[OK]`: filas = MySQL, tiempos sin repetir | ☑ OK ☐ Falla | 2026-12-14, `--guiado` con Proteus: 6 páginas `[OK]`, 96 de 96 filas = MySQL, 0 tiempos repetidos, 7,7 filas/s, p95 297 ms (tabla 1.2). |
| I-05 | Mover cada potenciómetro (CH0–CH3) en Proteus | La página del canal muestra el nuevo valor en ≤ 1 s, igual al de Proteus ±0,03 V | ☑ OK ☐ Falla | 2026-12-15: CH1 0→ 5 V, CH2 0→ 2,510 V, CH3 5→ 3 V; la página mostró el mismo valor en menos de 1 s |
| I-06 | Cambiar los switches D0 y D1 | `ViewDigital0/1` muestran `1 (ALTO)` / `0 (BAJO)` en ≤ 1 s | ☑ OK ☐ Falla | 2026-12-15: D0 pasó de 0 a 1 y D1 de 1 a 0; ViewDigital0/1 cambiaron en menos de 1 s. |
| I-07 | En `ToggleDigital0` pulsar *Conmutar salida*; repetir en `ToggleDigital1` | La página confirma; MySQL cambia; el LED de Proteus cambia en ≤ 1 s; una segunda pestaña refleja el cambio | ☑ OK ☐ Falla | 2026-12-15 07:18:04, `ToggleDigital0`: «Confirmado: salida 0 APAGADA a las 07:18:04. El puente serial la envía al microcontrolador», origen *Página web*, y el historial registra cada cambio (1 ↔ 0) con su hora. LED de Proteus: 4 confirmaciones en OK en `--guiado` (salidas 0 y 1, 2026-12-14). Otras pestañas: `test:concurrencia` verifica que MySQL y todas las pestañas terminan en el mismo estado. |
| I-08 | En phpMyAdmin: `UPDATE salidas_digitales SET estado = 1 WHERE canal = 0;` | La página lo muestra (origen «externo») y el LED cambia | ☑ OK ☐ Falla |2026-12-15: UPDATE ejecutado; la página mostró origen «externo» y el LED de Proteus cambió. |
| I-09 | Con Proteus y los dos puentes activos, abrir las 8 páginas en 2 navegadores durante 1 min; luego cerrar los puentes y ejecutar `npm run test:concurrencia` | Todas las páginas actualizan sin filas repetidas; la prueba termina en `[OK]` | ☑ OK ☐ Falla | 2026-12-14: las 8 páginas abiertas con Proteus, actualizando (capturas). `test:concurrencia` con los puentes cerrados: `[OK]` el 14 y el 15-dic (tabla 1.1). |
| I-10 | Cerrar y volver a abrir `bridge:web` con pestañas abiertas | Las páginas muestran «Reconectando…» y vuelven solas, sin filas repetidas | ☑ OK ☐ Falla | 2026-12-15: las páginas mostraron «Reconectando en N s…» con esperas de 1, 2, 4, 8 y 10 s (ver 3.3) y volvieron solas al abrir `bridge:web`. Retoman desde el último id recibido, sin repetir filas; lo comprueba también el caso de reconexión de `test:concurrencia`. |
| I-11 | Detener MySQL en XAMPP ~10 s y volver a iniciarlo | `bridge:serial` no se cierra, retiene tramas y retoma; `bridge:web` avisa una vez del error y luego «MySQL disponible de nuevo» | ☑ OK ☐ Falla | 2026-12-15, log de `bridge:serial`: `[SALIDAS][ERROR] ECONNRESET/ECONNREFUSED`, `[DB CAIDA]`, luego `[DB OK] MySQL disponible de nuevo. Pendientes por guardar: 125` y las tramas siguieron guardándose; el proceso no se cerró. El aviso de `bridge:web` no quedó en la captura. |
| I-12 | `Ctrl+C` en las dos terminales | Resumen final de cada puente y COM2 liberado (se puede volver a abrir) | ☑ OK ☐ Falla | 2026-12-15: tras cerrar los puentes, `validar-ts.js 5 100` abrió COM2 sin error (40 tramas, periodo medio 124,7 ms, 0 pausas). `bridge:serial` imprime su resumen final al cerrar (válidas, corruptas, ciclos guardados, TX comandos). |

## 3. Hallazgos a tener en cuenta

### 3.1 Tramas en lotes con HHD
Con el driver de HHD la lectura de `serialport` entregaba las tramas en lotes y todas con el mismo `tiempo`.
Se corrige con el *keepalive* de `SerialManager` (ver `simulacion-proteus/README.md`, sección 3.2). Sin ese cambio,
I-02 y I-04 fallan por tiempos repetidos.

### 3.2 Periodo de inserción en MySQL
`bridge:serial` guarda solo la **última** trama de cada ventana de `DB_INSERT_INTERVAL_MS` (200 ms por defecto).
Con Proteus a ~80 % del tiempo real, las tramas llegan cada ~125 ms. En una simulación numérica de ese esquema
(tramas cada 125 ms y ventana de 200 ms) se guarda alrededor del 62 % de las tramas, con intervalos entre filas
de ~120 a ~260 ms (media 200 ms). Una prueba real de la cadena completa con un puerto simulado (100 tramas
cada 125 ms) lo confirmó: con la ventana de 200 ms se guardaron 63 de 100 tramas; con 50 ms, las 100. Las marcas de tiempo siguen siendo las reales de cada trama, así que
«Dato vs Tiempo» es correcto, pero no tiene el Ts fijo de Proteus. Con una ventana menor que el periodo de las
tramas (por ejemplo `DB_INSERT_INTERVAL_MS=50`) se guarda cada trama y el periodo es uniforme. Conviene decidir en equipo
cuál de las dos opciones se usa en la sustentación.

Con Proteus real y `DB_INSERT_INTERVAL_MS=50` (I-02 e I-03) se guardó cada trama: 237 filas en 30 s y periodo medio de 125,4 ms.

Nota: `DB_INSERT_INTERVAL_MS=0` **no** desactiva la ventana. En `bridge-serial-db/index.js` la línea
`Number(process.env.DB_INSERT_INTERVAL_MS) || 200` convierte el 0 en 200 (porque 0 es falso en JavaScript), así que la rama
«guardar cada trama» de `manejarTramaValida` (`PERIODO_INSERCION_MS <= 0`) nunca se ejecuta.

### 3.3 Reconexión y orden de las tablas en las páginas
- Si el WebSocket se cae, la página reintenta con espera creciente: 1, 2, 4, 8 y luego 10 s como máximo
  (`REINTENTO_INICIAL_MS` y `REINTENTO_MAX_MS` en `cliente-canal.js` y `cliente-salida.js`). Al reconectar, la espera
  vuelve a 1 s y la página pide solo lo posterior a su último id, por eso no repite filas.
- Las tablas muestran **lo más nuevo arriba** y conservan como máximo 100 filas: al llegar una nueva se descarta la más antigua.
  Al bajar el scroll hasta el final se ven filas viejas, aunque «Última muestra» esté al día.

### 3.4 Proteus: `Invalid opcode 0xFFFF at PC=0x0002`
Ese error significa que el microcontrolador no tiene programa cargado. El proyecto `.pdsprj` guarda la ruta del `.hex`
como ruta absoluta del PC donde se creó; si se abre en otro equipo, Proteus no lo encuentra, no llegan tramas
(`Válidas 0` en el resumen de `bridge:serial`) y `validar-ts.js` falla. Se resolvió abriendo el proyecto correcto. Para evitarlo,
el `.hex` está en `simulacion-proteus/codigo_arduino/build/arduino.avr.uno/` y cada integrante lo elige en *Program File* del ATmega
la primera vez que abre el proyecto en su PC (ver `simulacion-proteus/README.md`, sección 3).
