# Simulación en Proteus y puente virtual COM1 ↔ COM2

Tarea #4 (HU-01): validar el esquema de Proteus (COM1) y el puente virtual
COM1 ↔ COM2 trabajando a una frecuencia de muestreo (Ts) **fija**.

## 1. Cadena de comunicación

```
ATmega328P (Proteus) → COMPIM (COM1) ⇄ puente virtual ⇄ COM2 → Node.js (bridge-serial-db)
```

| Elemento | Configuración |
|---|---|
| Microcontrolador | ATmega328P, fuses: CLKDIV8 **sin** programar, CKSEL = Ext. Crystal 8 MHz, Clock Frequency = 16 MHz |
| COMPIM (Proteus) | Puerto **COM1**, 9600 baudios, 8 bits, sin paridad, 1 stop (8-N-1) |
| Conexión micro ↔ COMPIM | TXD del micro → TXD del COMPIM y RXD del micro ← RXD del COMPIM (**sin cruzar**; cruzarlos produce *Logic contention on net TXD*) |
| Puente virtual | HHD Free Virtual Serial Ports: par **COM1 ↔ COM2** |
| Node.js | Abre **COM2** (variable `SERIAL_PORT` del `.env`), 9600 8-N-1 |

> Proteus y Node abren puertos distintos del mismo par. Si Node abre COM1, Proteus
> queda bloqueado y viceversa.

## 2. Ts fijo

- El firmware transmite desde el arranque con **Ts = 100 ms** y no necesita ningún
  comando para empezar. En esta práctica el Ts **no se modifica** durante la operación.
- Si se reinicia el micro, vuelve a 100 ms.
- Trama de telemetría (8 bits, 12 bytes): `7A 7B DIG CH0..CH7 7C`. Node conserva
  CH0–CH3 y los bits 0 y 1 del byte `DIG`.
- Proteus puede correr por debajo del tiempo real (en el Lab 3 se midió ~80 %, es
  decir ~125 ms reales por cada 100 ms simulados), o muy cerca del 100 % si el PC va
  holgado. El script informa el ritmo medido; lo importante es que el periodo sea
  **estable**, no que valga exactamente 100 ms.

## 3. Cómo validar

1. Activar el par COM1 ↔ COM2 en HHD Free Virtual Serial Ports.
2. Abrir `Lab4Interfaces.pdsprj` en Proteus. Doble clic en el ATmega328P → en *Program File* elegir
   `codigo_arduino/build/arduino.avr.uno/codigo_arduino.ino.hex` (de esta misma carpeta) → OK.
   El proyecto guarda la ruta del PC donde se creó, así que en otro PC hay que elegirla de nuevo;
   si Proteus muestra `Invalid opcode 0xFFFF at PC=0x0002`, no encontró el `.hex`. Luego pulsar **Play**.
3. Desde la raíz del repo, con Proteus simulando:

   ```
   node scripts/validar-ts.js 30 100
   ```

   (30 segundos de medición, Ts del firmware = 100 ms).
   No ejecutarlo a la vez que `npm run bridge:serial` ni `npm run test:serial`,
   porque abren el mismo puerto.
4. Hacer una corrida **sin tocar nada** (mide la estabilidad pura) y otra moviendo
   los potenciómetros y los switches: el informe debe mostrar rango en CH0–CH3 y
   valores {0, 1} en D0 y D1.
5. Criterios de aceptación (los evalúa el propio script):
   - al menos 20 tramas válidas y **cero** corruptas;
   - **llegada continua**: las tramas no llegan acumuladas en lotes;
   - **sin pausas**: ningún hueco de más de 3 periodos típicos sin tramas;
   - **cadencia estable**: en cada segundo llegan las tramas esperadas (±20 %, mínimo ±1).
   Con llegada continua el ritmo y la cadencia se calculan con el **periodo medio**, que es
   exacto aunque cada trama se detecte con ~20–30 ms de variación (la mediana queda un poco
   por debajo). Si hay pausas o lotes se usa la **mediana**, porque el promedio se distorsiona.

### 3.1 Si las tramas llegan en lotes (aislar la causa sin Proteus)

Si el informe dice `ENTREGA POR LOTES`, las tramas se generan a ritmo constante pero algo
de la cadena las retiene y las entrega de golpe cada varios segundos. Para saber si lo
hace Proteus o el puente virtual, se reemplaza a Proteus por un emisor de Node:

1. Cerrar Proteus (libera COM1) y mantener activo el par COM1 ↔ COM2.
2. Terminal 1: `node scripts/emisor-prueba.js 45 100`
   (transmite por COM1 una trama de 12 bytes cada 100 ms durante 45 s).
3. Terminal 2, justo después: `node scripts/validar-ts.js 30 100`

| Resultado con el emisor | Conclusión |
|---|---|
| Llegada continua, `Ts FIJO VALIDADO` | El puente COM1 ↔ COM2 y la lectura de COM2 están bien; la retención viene de Proteus (COMPIM o la simulación). |
| Sigue llegando en lotes | La retención está en el puente virtual (HHD) o en la lectura de COM2. |

### 3.2 Hallazgo: lectura de COM2 en lotes con HHD y su solución

Con el emisor de Node (Proteus cerrado) las tramas seguían llegando en lotes, así que Proteus
no era la causa. Una lectura con PowerShell/.NET del mismo par COM1 ↔ COM2 sí era continua
(+12 bytes cada ~0,1 s). El problema está en la lectura pendiente de `serialport` en Windows
con el driver de HHD, que no se completa al llegar datos. `scripts/diag-lectura.js` lee COM2
sin `SerialManager` ni parser y registra cada evento `data`:

| Prueba (10 s cada una) | Resultado |
|---|---|
| `base` (opciones por defecto) | En lotes: un solo evento de 12 bytes, justo al cerrar el puerto |
| `sin-dtr-rts`, `hwm-pequeno` | En lotes, igual que `base` |
| `sondeo` (`port.get()` cada 100 ms) | Continuo: 95 eventos, mediana 108 ms |
| `sondeo-20` (cada 20 ms) | Continuo: 100 eventos de 12 bytes, mediana 93 ms |
| `sondeo-500` (cada 500 ms) | Llega en bloques de ~500 ms (60 bytes): el sondeo es lo que despierta la lectura |
| `base` repetida al final | En lotes de nuevo (no era un efecto del orden) |

**Solución:** `SerialManager` consulta las líneas de modem cada `SERIAL_KEEPALIVE_MS` ms
(20 por defecto; `0` lo desactiva) mientras el puerto está abierto. Es una consulta ligera
y no afecta a puertos reales. Para repetir el diagnóstico:
`node scripts/emisor-prueba.js 70 100` y, en otra terminal,
`node scripts/diag-lectura.js COM2 10 --solo=base,sondeo-500,sondeo-20,base`.

## 4. Resultados de la validación

| Fecha | Duración | Tramas válidas | Corruptas | Periodo medio (ms) | Pausas | Resultado |
|---|---|---|---|---|---|---|
| 2026-12-09 | 30 s | 240 | 0 | 125,0 (mediana 124,0) | 0 | Ts FIJO VALIDADO (sin tocar canales) |
| 2026-12-09 | 30 s | 240 | 0 | 125,2 (mediana 124,0) | 0 | Ts FIJO VALIDADO (moviendo potenciómetros y switches) |
| 2026-12-14 | 30 s | 239 | 0 | 125,1 (mediana 123,6) | 0 | Ts FIJO VALIDADO (con serialManager de Mysql_data_base + keepalive; canales sin mover) |

Proteus simula a ~80 % del tiempo real: 100 ms simulados = 125 ms reales, igual que en el
Lab 3. El Ts es fijo en tiempo de simulación y el periodo real es estable (desviación de
4,6 ms sin tocar nada y 8,3 ms moviendo los canales). En la segunda corrida CH0–CH3 y
D0/D1 cambiaron de valor, es decir, los potenciómetros y switches responden.

Evidencia adjunta en la tarjeta de Taiga: captura del esquema en Proteus, captura del
par COM1 ↔ COM2 activo y salida de `validar-ts.js`.
