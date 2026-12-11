// =====================================================================
// descargar-datos.mjs — Lo ejecuta la GitHub Action cada hora.
//
// Descarga los datos oficiales, los deja pequeños y ordenados, y los guarda
// en la carpeta data/ para que se publiquen junto a la app.
//
// Si una API falla, NO dejamos la app sin datos: recuperamos el archivo que
// ya estaba publicado (SITE_URL es la dirección de la app en GitHub Pages).
//
// Uso:  node scripts/descargar-datos.mjs
// =====================================================================
import { mkdir, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { leerRespuestaREE } from '../js/calculos.js';
import { urlLuzREE, URLS_GASOLINERAS } from '../js/fuentes.js';
import { compactarMinisterio } from '../js/calculos-gasolina.js';

const ejecutar = promisify(execFile);
const CARPETA = new URL('../data/', import.meta.url);
const SITE_URL = process.env.SITE_URL ?? '';
const CABECERAS = { 'User-Agent': 'Mozilla/5.0 (compatible; luzas-datos/1.0)', Accept: 'application/json' };

async function conCurl(url, segundos) {
  const { stdout } = await ejecutar('curl', [
    '-sS', '--fail', '--compressed', '--connect-timeout', '60', '--retry', '3', '--retry-all-errors',
    '--max-time', String(segundos + 120), '-H', `User-Agent: ${CABECERAS['User-Agent']}`, '-H', 'Accept: application/json', url,
  ], { maxBuffer: 64 * 1024 * 1024 });
  return stdout;
}

async function pedirJSON(url, segundos = 60) {
  let r;
  try {
    r = await fetch(url, { headers: CABECERAS, signal: AbortSignal.timeout(segundos * 1000) });
  } catch (e) {
    // "fetch failed" no dice nada: mostramos la causa real (certificado, DNS, tiempo…).
    const causa = e.cause ? ` (${e.cause.code ?? ''} ${e.cause.message ?? ''})`.replace('( ', '(') : '';
    // Algunos servidores tardan en aceptar la conexión más de los 10 s que espera
    // fetch: lo intentamos con curl, que espera más y reintenta solo.
    try {
      return JSON.parse(await conCurl(url, segundos));
    } catch (e2) {
      throw new Error(`${url}: ${e.message}${causa} · curl: ${e2.message.split('\n')[0]}`);
    }
  }
  if (!r.ok) throw new Error(`${url} respondió ${r.status}`);
  return r.json();
}

// ---- Luz ------------------------------------------------------------------
async function descargarLuz() {
  const horas = leerRespuestaREE(await pedirJSON(urlLuzREE()));
  if (horas.length < 23) throw new Error(`REE devolvió solo ${horas.length} horas`);
  return {
    actualizado: new Date().toISOString(),
    fuente: 'Red Eléctrica de España (apidatos.ree.es) · PVPC 2.0TD',
    unidad: '€/kWh',
    horas,
  };
}

// ---- Gasolineras ------------------------------------------------------------
async function descargarGasolineras() {
  // Prueba cada dirección del Ministerio hasta que una responda bien.
  const fallos = [];
  for (const url of URLS_GASOLINERAS) {
    try {
      const compacto = compactarMinisterio(await pedirJSON(url, 180));
      if (compacto.estaciones.length < 5000) throw new Error(`${url}: solo ${compacto.estaciones.length} gasolineras`);
      return {
        actualizado: new Date().toISOString(),
        fuente: `Ministerio para la Transición Ecológica (${new URL(url).hostname})`,
        unidad: '€/litro',
        ...compacto,
      };
    } catch (e) {
      fallos.push(e.message);
    }
  }
  throw new Error(fallos.join(' · '));
}

// ---- Utilidad: descarga con plan B ------------------------------------------
async function guardar(nombre, descargar) {
  let datos;
  try {
    datos = await descargar();
    console.log(`✔ ${nombre}: descargado`);
  } catch (error) {
    console.warn(`⚠ ${nombre}: fallo al descargar (${error.message}). Intento recuperar la copia publicada…`);
    if (!SITE_URL) throw error;
    // Se reintenta varias veces: si un fallo puntual impide recuperar la copia,
    // se publicaría la web sin ella y se perdería para siempre.
    const url = new URL(`data/${nombre}`, SITE_URL).href;
    for (let intento = 1; ; intento++) {
      try { datos = await pedirJSON(`${url}?intento=${intento}`); break; } catch (e) {
        if (intento >= 4) throw e;
        console.warn(`  reintento ${intento}: ${e.message}`);
        await new Promise((r) => setTimeout(r, 5000 * intento));
      }
    }
    console.log(`✔ ${nombre}: se mantiene la copia publicada anterior`);
  }
  await writeFile(new URL(nombre, CARPETA), JSON.stringify(datos));
}

await mkdir(CARPETA, { recursive: true });
const tareas = [['luz.json', descargarLuz], ['gasolineras.json', descargarGasolineras]];
let fallos = 0;
for (const [nombre, fn] of tareas) {
  try { await guardar(nombre, fn); } catch (e) { fallos++; console.error(`✘ ${nombre}: ${e.message}`); }
}
// Si falla una fuente, se publica igualmente la otra (la app sabe arreglárselas).
// Solo si fallan TODAS, la Action termina en error y GitHub te avisa por correo.
if (fallos === tareas.length) process.exitCode = 1;
