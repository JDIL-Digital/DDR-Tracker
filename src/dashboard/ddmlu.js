// DD/MLU (Directional Drilling / Mud Logging Unit) data layer.
//
// ⚠️ MOCK SEAM — there is NO DD/MLU data in Supabase yet. loadDDMLUReport() returns a
// hardcoded object built from a real sample report (AMBK / Rig CW-3, DPR #8). Every
// DD/MLU component reads from THIS loader's return value — components never hardcode
// values. When the real tables land, swap only the body of loadDDMLUReport() for a
// Supabase query that returns the SAME shape (the DATA CONTRACT below); the components
// stay unchanged.
//
// DATA CONTRACT (loadDDMLUReport resolves to this shape):
//   header       { client, well, rig, field, jobNo, contractName, setType, reportNo,
//                  reportCycleFrom, reportCycleTo, operatingYN }
//   depth        { md, sectionTD, holeSize, cumMeterage, depthStart, depthEnd, meterage,
//                  drillingHrs, cumDrillingHrs }
//   inclination  { maxInc, plannedMaxInc, azm, dls }
//   surveys[]    { sd, inc, azm, tvd, md, dls }
//   activity[]   { from, to, summary }
//   currentOperation (string)
//   mudPumps     { mp1Make, mp2Make, pumpType, liner, holeSize, sectionTD, cementPlugBump }
//   personnel    { jindalDD[], jindalMWD[], ongcReps[] }
//   equipment    { sdmmSet, mwdSet, mwdBrt, mwdArt, sdmmBrt, sdmmArt, jarBrt, jarArt,
//                  mwdSetsAvailableNote,
//                  brtArt[]  { tool, brt, art, date, hrs24 },
//                  inventory { sdmm[]{size,serial,qty}, stabilizers[]{size,qty},
//                              mwdJar[]{tool,serials,qty}, subsXover[]{item,qty} } }
//   hours        { operatingYN, standbyYN, gammaYN, mwdBrtHrs, sdmmBrtHrs, jarBrtHrs, circHrs,
//                  cumCirculation, shutdownTime, shutdownNote,
//                  opStandbyZero { mwd{op,standby,zero}, sdmm{...}, jar{...} },
//                  cycleContext (string) }
//
// A field with no value in the source is `null` (components render an honest "— not
// reported" / "—"), never an invented number.

// The one mock report, built from the real AMBK / CW-3 DPR #8 sample. Values the sample
// did not carry are left null (the equipment BRT/ART set-serial fields); tool-hours that
// read 0 ARE reported zeros, kept as 0.
const MOCK_REPORT = {
  header: {
    client: 'ONGC',
    well: 'AMBK',
    rig: 'CW-3',
    field: 'AHMEDABAD',
    jobNo: 'JDIL-AHMD-02-31',
    contractName: 'AHMD GEMC-1', // placeholder contract name
    setType: 'Main Set',
    reportNo: 8,
    reportCycleFrom: '09.12.2026 07:00',
    reportCycleTo: '10.12.2026 07:00',
    operatingYN: 'Y',
  },
  depth: {
    md: 404,
    sectionTD: 400,
    holeSize: '12.25"',
    cumMeterage: 304,
    depthStart: 404,
    depthEnd: 404,
    meterage: 0,
    drillingHrs: 0,
    cumDrillingHrs: 0, // DPR #8 reports 0 cumulative drilling hrs (no drilling this cycle)
  },
  inclination: {
    maxInc: 17.0,
    plannedMaxInc: 18.0,
    azm: 172.1,
    dls: 1.61,
  },
  // Directional surveys (shallowest → deepest). sd = survey (sensor) depth.
  surveys: [
    { sd: 330, inc: 14.2, azm: 169.2, tvd: 327.62, md: 345, dls: 1.94 },
    { sd: 359, inc: 15.4, azm: 171.4, tvd: 355.65, md: 374, dls: 1.37 },
    { sd: 389, inc: 17.0, azm: 172.1, tvd: 384.46, md: 404, dls: 1.61 },
  ],
  // 24-hour rig activity log (07:00 → 07:00). No drilling this cycle: ran & cemented
  // casing at section TD, then WOC and began fitting the kill-side valve.
  activity: [
    { from: '07:00', to: '08:30', summary: 'Held PJSM. Circulated hole clean & took bottoms up (TBM) at 404 m.' },
    { from: '08:30', to: '12:00', summary: 'POOH with 12¼" BHA; laid down directional tools (MWD / SDMM).' },
    { from: '12:00', to: '18:00', summary: 'Rigged up & lowered 9⅝" surface casing string to section TD (400 m).' },
    { from: '18:00', to: '21:00', summary: 'Rigged up cementing unit; circulated & conditioned mud for cement job.' },
    { from: '21:00', to: '00:00', summary: 'Cement job — pumped slurry, bumped plug 550 → 1000 PSI, checked floats holding.' },
    { from: '00:00', to: '05:00', summary: 'WOC (waiting on cement).' },
    { from: '05:00', to: '07:00', summary: 'N/D cement head; rigged up 13⅝" BOP stack. Commenced fitting of kill-side valve (IIP).' },
  ],
  currentOperation: 'FURTHER FITTING OF KILL SIDE VALVE IIP.',
  mudPumps: {
    mp1Make: 'GARDNER-DENVER',
    mp2Make: 'GARDNER-DENVER',
    pumpType: 'TRIPLEX',
    liner: '9" / 7"',
    holeSize: '12.25"',
    sectionTD: 400,
    cementPlugBump: '550 → 1000 PSI',
  },
  personnel: {
    jindalDD: ['Sundeep Kumar Lotla', 'Sachin Chhatbar'],
    jindalMWD: ['Harsh Vardhan Singh Bhati', 'Vivek Pradeepan A'],
    ongcReps: ['Dilip Kumar', 'Prashant Vora', 'Basava Prabhu', 'Mithinga Boro'],
  },
  equipment: {
    sdmmSet: 'AHMD MAIN SET-2',
    mwdSet: 'AHMD MAIN SET-2',
    mwdBrt: null,
    mwdArt: null,
    sdmmBrt: null,
    sdmmArt: null,
    jarBrt: null,
    jarArt: null,
    mwdSetsAvailableNote: '2 Sets Available (#1 & #2)',
    // 24h BRT→ART tracking per tool (empty times where the tool was not run this cycle).
    brtArt: [
      { tool: 'MWD', brt: '14:00', art: '18:00', date: '2026-12-09', hrs24: 4.0 },
      { tool: 'SDMM', brt: null, art: null, date: '2026-12-09', hrs24: 0.0 },
      { tool: 'JAR', brt: null, art: null, date: '2026-12-09', hrs24: 0.0 },
    ],
    // Serial-tracked tool inventory, grouped for the "Equipment & Tool Inventory" panel:
    //   sdmm / stabilizers (SDMM & Stabilizers tab), mwdJar (MWD & JAR tab),
    //   subsXover (Subs & Crossovers tab).
    inventory: {
      sdmm: [
        { size: '8"', serial: 'S/N 7186-2391130-2391126, 7187-2391131-2391128', qty: 2 },
        { size: '6 3/4"', serial: 'S/N 7182-2391138-2391134, 7185-2391140-2391137', qty: 2 },
      ],
      stabilizers: [
        { size: '12" · 12 1/6" · 11 3/4"', qty: 4 },
        { size: '8" · 8 1/8" · 7 3/4"', qty: 4 },
      ],
      mwdJar: [
        { tool: 'Pulser Driver', serials: '6420, 03097', qty: 2 },
        { tool: 'Electronics', serials: '12D0168T, AM-1512', qty: 2 },
        { tool: 'Gamma', serials: 'IV8H2-02, ITWR7-01', qty: 2 },
        { tool: 'Battery Barrel', serials: '108662, 108663', qty: 2 },
        { tool: '6 1/2" D-JAR', serials: 'CW-765100-2, CW-2161085-1', qty: 2 },
      ],
      subsXover: [
        { item: 'Monels (NMDC): 8"(4) · 6 1/2"(4)', qty: 8 },
        { item: 'UBHO Subs: 8"(2) · 6 3/4"(2)', qty: 4 },
        { item: 'Float Subs: 8"(2) · 6 3/4"(2)', qty: 4 },
        { item: 'X-Over: 4IF PX4½IF B · 4½IF PX4IF B · 6⅝REG PX4IF B · 6⅝REG PX4½IF B', qty: 4 },
        { item: 'Lifting Subs: 6 5/8 R(4) · 4 1/2 IF(1) · 4 IF(3)', qty: 8 },
      ],
    },
  },
  hours: {
    operatingYN: 'Y',
    standbyYN: 'N',
    gammaYN: 'N',
    mwdBrtHrs: 0,
    sdmmBrtHrs: 0,
    jarBrtHrs: 0,
    circHrs: 0,
    cumCirculation: 0.0,
    shutdownTime: 0.0,
    shutdownNote: 'No equipment shutdowns in DPR #8',
    // DPR bottom summary matrix: operating / standby / zero hours per tool service.
    opStandbyZero: {
      mwd: { op: 0.0, standby: 0.0, zero: 0.0 },
      sdmm: { op: 0.0, standby: 0.0, zero: 0.0 },
      jar: { op: 0.0, standby: 0.0, zero: 0.0 },
    },
    cycleContext:
      '0.0 drilling and tool BRT hours recorded during this 24-hour cycle because Rig CW-3 ' +
      'was executing 9 5/8" surface casing lowering, cementing (550 → 1000 PSI), WOC, and ' +
      '13 5/8" BOP stack / kill side valve fitting.',
  },
}

// ---------------------------------------------------------------------------
// Report-selector option lists (Asset → Contract → Set → Date cascade).
// ⚠️ MOCK — these are hardcoded for now and will be replaced by DB-backed lists
// when the DD/MLU schema lands. Shapes are kept trivial (plain string arrays) so the
// swap is a body-only change.
// ---------------------------------------------------------------------------

// The 11 standard assets (field/basin codes).
const DDMLU_ASSETS = ['AHMD', 'MHSN', 'CMBY', 'ANK', 'RJY', 'KRK', 'TRP', 'AGR', 'BKR', 'DIL', 'OIL INDIA']

// Sets are the same everywhere for now.
const DDMLU_SETS = ['Main Set', 'Split Set']

// Asset → contract names (the FULL subject-line Contract Name is the option value).
// MOCK — hardcoded for now; becomes DB-backed when the schema lands. RJY, AGR and
// OIL INDIA have no active contracts yet.
const DDMLU_CONTRACTS = {
  AHMD: ['AHMD_GEMC-1', 'AHMD_VDA-1', 'AHMD_VDA-2', 'AHMD_VDA-3'],
  MHSN: ['MHSN_GEM-1', 'MHSN_GEM-2', 'MHSN_VDA-1', 'MHSN_VDA-2'],
  CMBY: ['CMBY_VDA-1'],
  ANK: ['ANK_VBA-1'],
  TRP: ['TRP_GEMC-1'],
  KRK: ['KRK_VDA-1'],
  BKR: ['BKR_GEM-1'],
  DIL: ['DILR_GEM-1'],
  RJY: [],
  AGR: [],
  'OIL INDIA': [],
}

// Default selection (matches the single mock sample). Contract is the full name.
export const DDMLU_DEFAULTS = { asset: 'AHMD', contract: 'AHMD_GEMC-1', set: 'Main Set', date: '2026-12-09' }

export function getDDMLUAssets() { return [...DDMLU_ASSETS] }

// Contracts available for an asset (full contract names). Empty array = no active
// contracts yet (the Contract dropdown shows a disabled "No active contracts" state).
export function getContractsForAsset(asset) {
  return asset && DDMLU_CONTRACTS[asset] ? [...DDMLU_CONTRACTS[asset]] : []
}

export function getDDMLUSets() { return [...DDMLU_SETS] }

// Deep-clone so a consumer can never mutate the shared mock between renders.
const clone = (o) => (typeof structuredClone === 'function' ? structuredClone(o) : JSON.parse(JSON.stringify(o)))

// Load one DD/MLU report. FOR NOW returns the hardcoded mock regardless of the
// arguments (there is only one sample). Async + argument signature match the eventual
// Supabase query so the swap is body-only.
//
// Later: SELECT the report for (contractId, setType, date) and map it into the contract
// shape above.
export async function loadDDMLUReport(/* contractId, setType, date */) {
  return clone(MOCK_REPORT)
}
