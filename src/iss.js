// International Space Station (ISS, NORAD 25544) Orbital Ephemeris & Propagator
// Hybrid approach: fetches live TLEs when online (cached in localStorage) and
// propagates analytically with J2 secular perturbations synced to simulation time.

const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;
const TWO_PI = Math.PI * 2;

const MU_KM3_S2 = 398600.4418;
const RE_KM = 6378.137;
const J2 = 1.08262668e-3;

const TLE_CACHE_KEY = 'seismic_iss_tle_v1';
const TLE_CACHE_TTL_MS = 6 * 3600 * 1000;

export const FALLBACK_ISS_TLE_LINES = [
  '1 25544U 98067A   26335.50000000  .00016717  00000-0  10270-3 0  9000',
  '2 25544  51.6416 247.4627 0006703 130.5360 325.0288 15.49815350482100',
];

function normalizeLon(lon) {
  return ((((lon + 180) % 360) + 360) % 360) - 180;
}

function getGMSTDeg(date) {
  const j2000Ms = Date.UTC(2000, 0, 1, 12, 0, 0);
  const d = (date.getTime() - j2000Ms) / 86400000;
  const gmst = 280.46061837 + 360.98564736629 * d;
  return ((gmst % 360) + 360) % 360;
}

function getSubsolarECEF(date) {
  const j2000Ms = Date.UTC(2000, 0, 1, 12, 0, 0);
  const d = (date.getTime() - j2000Ms) / 86400000;
  const g = (357.529 + 0.98560028 * d) * DEG2RAD;
  const q = 280.459 + 0.98564736 * d;
  const L = (q + 1.915 * Math.sin(g) + 0.020 * Math.sin(2 * g)) * DEG2RAD;
  const eps = (23.439 - 0.00000036 * d) * DEG2RAD;

  const lat = Math.asin(Math.sin(eps) * Math.sin(L));
  const ra = Math.atan2(Math.cos(eps) * Math.sin(L), Math.cos(L)) / DEG2RAD;
  let eotDeg = ((q % 360) + 360) % 360 - ((ra % 360) + 360) % 360;
  if (eotDeg > 180) eotDeg -= 360;
  if (eotDeg < -180) eotDeg += 360;

  const utcHours =
    date.getUTCHours() +
    date.getUTCMinutes() / 60 +
    date.getUTCSeconds() / 3600 +
    date.getUTCMilliseconds() / 3600000;

  const lon = normalizeLon((12 - utcHours) * 15 - eotDeg) * DEG2RAD;
  const cosLat = Math.cos(lat);
  return [cosLat * Math.cos(lon), cosLat * Math.sin(lon), Math.sin(lat)];
}

/**
 * Parses a standard NORAD 2-line element set into numeric orbital parameters.
 */
export function parseTLE(line1, line2) {
  if (typeof line1 !== 'string' || typeof line2 !== 'string') return null;
  const l1 = line1.trim();
  const l2 = line2.trim();
  if (!l1.startsWith('1 ') || !l2.startsWith('2 ') || l1.length < 68 || l2.length < 68) {
    return null;
  }

  const epochYear2 = parseInt(l1.slice(18, 20), 10);
  const epochDay = parseFloat(l1.slice(20, 32));
  if (!Number.isFinite(epochYear2) || !Number.isFinite(epochDay)) return null;

  const epochYear = epochYear2 >= 57 ? 1900 + epochYear2 : 2000 + epochYear2;
  const epochMs = Date.UTC(epochYear, 0, 1, 0, 0, 0) + (epochDay - 1) * 86400000;

  const incDeg = parseFloat(l2.slice(8, 16));
  const raanDeg = parseFloat(l2.slice(17, 25));
  const eccStr = l2.slice(26, 33).trim();
  const ecc = parseFloat(`0.${eccStr}`);
  const argpDeg = parseFloat(l2.slice(34, 42));
  const m0Deg = parseFloat(l2.slice(43, 51));
  const nRevPerDay = parseFloat(l2.slice(52, 63));

  if (
    ![incDeg, raanDeg, ecc, argpDeg, m0Deg, nRevPerDay].every(Number.isFinite) ||
    nRevPerDay <= 0 ||
    ecc < 0 ||
    ecc >= 1
  ) {
    return null;
  }

  return {
    line1: l1,
    line2: l2,
    epochMs,
    incDeg,
    raanDeg,
    ecc,
    argpDeg,
    m0Deg,
    nRevPerDay,
  };
}

export function getFallbackISSTLE() {
  return parseTLE(FALLBACK_ISS_TLE_LINES[0], FALLBACK_ISS_TLE_LINES[1]);
}

/**
 * Synchronously reads a fresh ISS TLE from localStorage if present and within TTL.
 */
export function getCachedISSTLE() {
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(TLE_CACHE_KEY);
      if (raw) {
        const cached = JSON.parse(raw);
        if (cached && Date.now() - cached.fetchedAt < TLE_CACHE_TTL_MS) {
          const parsed = parseTLE(cached.line1, cached.line2);
          if (parsed) return parsed;
        }
      }
    }
  } catch {
    // Ignore localStorage read/parse errors
  }
  return null;
}

/**
 * Fetches live ISS TLE from CelesTrak (or wheretheiss.at fallback) with 6h localStorage cache.
 * Always resolves to a valid TLE object (falling back to built-in TLE if offline).
 */
export async function fetchLatestISSTLE() {
  const cached = getCachedISSTLE();
  if (cached) return cached;

  const endpoints = [
    {
      url: 'https://celestrak.org/NORAD/elements/gp.php?CATNR=25544&FORMAT=TLE',
      type: 'tle',
    },
    {
      url: 'https://api.wheretheiss.at/v1/satellites/25544/tles',
      type: 'json',
    },
  ];

  for (const ep of endpoints) {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), 4500) : null;
    try {
      const res = await fetch(ep.url, {
        cache: 'no-store',
        signal: controller ? controller.signal : undefined,
      });
      if (!res.ok) continue;

      let line1 = '';
      let line2 = '';
      if (ep.type === 'tle') {
        const text = await res.text();
        const lines = text
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean);
        line1 = lines.find((s) => s.startsWith('1 ')) || '';
        line2 = lines.find((s) => s.startsWith('2 ')) || '';
      } else {
        const data = await res.json();
        line1 = data?.line1 || '';
        line2 = data?.line2 || '';
      }

      const parsed = parseTLE(line1, line2);
      if (parsed) {
        try {
          if (typeof localStorage !== 'undefined') {
            localStorage.setItem(
              TLE_CACHE_KEY,
              JSON.stringify({ line1: parsed.line1, line2: parsed.line2, fetchedAt: Date.now() })
            );
          }
        } catch {
          // Ignore storage quota errors
        }
        return parsed;
      }
    } catch {
      // Try next endpoint or fallback
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  return getFallbackISSTLE();
}

/**
 * Propagates the ISS position, velocity, and sunlight state for a given UTC Date.
 */
export function propagateISS(date = new Date(), tle = getFallbackISSTLE()) {
  const dtMin = (date.getTime() - tle.epochMs) / 60000;

  const n0 = (tle.nRevPerDay * TWO_PI) / 1440; // rad / min
  const n0Sec = n0 / 60; // rad / s
  const a = Math.cbrt(MU_KM3_S2 / (n0Sec * n0Sec)); // km

  const inc = tle.incDeg * DEG2RAD;
  const e = tle.ecc;
  const sinInc = Math.sin(inc);
  const cosInc = Math.cos(inc);

  // J2 secular perturbation rates (rad / min)
  const p = a * (1 - e * e);
  const factor = 1.5 * J2 * Math.pow(RE_KM / p, 2) * n0;
  const raanDot = -factor * cosInc;
  const argpDot = factor * (2 - 2.5 * sinInc * sinInc);
  const mDot = n0 + factor * Math.sqrt(1 - e * e) * (1 - 1.5 * sinInc * sinInc);

  const raan = tle.raanDeg * DEG2RAD + raanDot * dtMin;
  const argp = tle.argpDeg * DEG2RAD + argpDot * dtMin;
  let M = (tle.m0Deg * DEG2RAD + mDot * dtMin) % TWO_PI;
  if (M < 0) M += TWO_PI;

  // Solve Kepler's equation: E - e*sin(E) = M
  let E = M + e * Math.sin(M);
  for (let i = 0; i < 5; i++) {
    const f = E - e * Math.sin(E) - M;
    const fp = 1 - e * Math.cos(E);
    E -= f / fp;
  }

  const cosE = Math.cos(E);
  const sinE = Math.sin(E);
  const sqrtOneMinusE2 = Math.sqrt(1 - e * e);

  // Perifocal position (km) and velocity direction
  const r = a * (1 - e * cosE);
  const xP = a * (cosE - e);
  const yP = a * sqrtOneMinusE2 * sinE;

  const vScale = Math.sqrt(MU_KM3_S2 * a) / r; // km/s
  const vxP = -vScale * sinE;
  const vyP = vScale * sqrtOneMinusE2 * cosE;

  const cosO = Math.cos(raan);
  const sinO = Math.sin(raan);
  const cosW = Math.cos(argp);
  const sinW = Math.sin(argp);

  // Perifocal -> ECI rotation matrix components
  const Px = cosO * cosW - sinO * sinW * cosInc;
  const Py = sinO * cosW + cosO * sinW * cosInc;
  const Pz = sinW * sinInc;

  const Qx = -cosO * sinW - sinO * cosW * cosInc;
  const Qy = -sinO * sinW + cosO * cosW * cosInc;
  const Qz = cosW * sinInc;

  const xECI = Px * xP + Qx * yP;
  const yECI = Py * xP + Qy * yP;
  const zECI = Pz * xP + Qz * yP;

  const vxECI = Px * vxP + Qx * vyP;
  const vyECI = Py * vxP + Qy * vyP;
  const vzECI = Pz * vxP + Qz * vyP;

  // ECI -> ECEF rotation by GMST
  const gmstRad = getGMSTDeg(date) * DEG2RAD;
  const cosG = Math.cos(gmstRad);
  const sinG = Math.sin(gmstRad);

  const xECEF = cosG * xECI + sinG * yECI;
  const yECEF = -sinG * xECI + cosG * yECI;
  const zECEF = zECI;

  const vxECEF = cosG * vxECI + sinG * vyECI;
  const vyECEF = -sinG * vxECI + cosG * vyECI;
  const vzECEF = vzECI;

  const lat = Math.atan2(zECEF, Math.hypot(xECEF, yECEF)) * RAD2DEG;
  const lon = normalizeLon(Math.atan2(yECEF, xECEF) * RAD2DEG);
  const altKm = r - RE_KM;
  const speedKmh = Math.hypot(vxECI, vyECI, vzECI) * 3600;

  // Cylindrical Earth-shadow (eclipse) check in ECEF
  const sunECEF = getSubsolarECEF(date);
  const proj = xECEF * sunECEF[0] + yECEF * sunECEF[1] + zECEF * sunECEF[2];
  let sunlit = true;
  if (proj < 0) {
    const px = xECEF - proj * sunECEF[0];
    const py = yECEF - proj * sunECEF[1];
    const pz = zECEF - proj * sunECEF[2];
    const perpDist = Math.hypot(px, py, pz);
    if (perpDist < RE_KM * 0.998) {
      sunlit = false;
    }
  }

  // Normalized ECEF velocity vector for 3D spacecraft attitude
  const vNorm = Math.hypot(vxECEF, vyECEF, vzECEF) || 1;

  return {
    lat,
    lon,
    altKm,
    speedKmh,
    sunlit,
    velECEF: [vxECEF / vNorm, vyECEF / vNorm, vzECEF / vNorm],
  };
}

/**
 * Samples an orbital arc around `centerDate` for rendering the fading ISS ground/orbit trail.
 */
export function sampleISSTrail(
  centerDate = new Date(),
  tle = getFallbackISSTLE(),
  trailingMin = 6.9,
  leadingMin = 0,
  steps = 24
) {
  const baseMs = centerDate.getTime();
  const totalMin = trailingMin + leadingMin;
  const pts = [];
  for (let i = 0; i <= steps; i++) {
    const frac = i / steps;
    const offsetMin = -trailingMin + frac * totalMin;
    const d = new Date(baseMs + offsetMin * 60000);
    const state = propagateISS(d, tle);
    const tRel = offsetMin <= 0
      ? (trailingMin > 0 ? offsetMin / trailingMin : 0)
      : (leadingMin > 0 ? offsetMin / leadingMin : 0);
    pts.push({
      lat: state.lat,
      lon: state.lon,
      altKm: state.altKm,
      tRel, // [-1, 0] trailing, (0, 1] leading
    });
  }
  return pts;
}
