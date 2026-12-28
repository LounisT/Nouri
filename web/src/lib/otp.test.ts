import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  decodePolyline,
  describePlanError,
  encodePolyline,
  formatDistance,
  formatDuration,
  isRetryablePlanError,
  itineraryBadges,
  itineraryFareDzd,
  mockPlanTrip,
  rankItineraries,
  resolvePlanQuery,
  searchItineraries,
  type OtpItinerary,
  type OtpLeg,
  type OtpPlanResponse,
} from './otp'

// Toutes les données de ce fichier sont FICTIVES (lieux, lignes « TEST-* »,
// horaires) : elles ne décrivent pas le réseau d'Alger. fetch est remplacé,
// aucun appel réseau.

const A = { lat: 36.7, lon: 3.0, name: 'Départ fictif' }
const B = { lat: 36.8, lon: 3.1, name: 'Arrivée fictive' }
const T0 = Date.UTC(2030, 0, 15, 9, 0) // 10:00 à Alger
const MIN = 60_000

function leg(mode: OtpLeg['mode'], startMin: number, durMin: number, extra: Partial<OtpLeg> = {}): OtpLeg {
  return {
    mode,
    startTime: T0 + startMin * MIN,
    endTime: T0 + (startMin + durMin) * MIN,
    duration: durMin * 60,
    distance: durMin * 80,
    from: { name: 'Arrêt fictif X', lat: A.lat, lon: A.lon },
    to: { name: 'Arrêt fictif Y', lat: B.lat, lon: B.lon },
    legGeometry: { points: encodePolyline([[A.lon, A.lat], [B.lon, B.lat]]) },
    ...extra,
  }
}

const bus = (startMin: number, durMin: number, line = 'TEST-1', extra: Partial<OtpLeg> = {}) =>
  leg('BUS', startMin, durMin, { routeId: `test:${line}`, routeShortName: line, headsign: 'Terminus fictif', ...extra })

function itinerary(legs: OtpLeg[], extra: Partial<OtpItinerary> = {}): OtpItinerary {
  const startTime = legs[0].startTime
  const endTime = legs[legs.length - 1].endTime
  const walk = legs.filter((l) => l.mode === 'WALK')
  return {
    duration: (endTime - startTime) / 1000,
    startTime,
    endTime,
    walkTime: walk.reduce((s, l) => s + l.duration, 0),
    transitTime: legs.filter((l) => l.mode !== 'WALK').reduce((s, l) => s + l.duration, 0),
    waitingTime: 0,
    walkDistance: walk.reduce((s, l) => s + l.distance, 0),
    transfers: Math.max(0, legs.length - walk.length - 1),
    legs,
    ...extra,
  }
}

const plan = (...itineraries: OtpItinerary[]): OtpPlanResponse => ({ plan: { itineraries } })
const noPath: OtpPlanResponse = { plan: { itineraries: [] }, error: { id: 404, msg: 'x', message: 'PATH_NOT_FOUND' } }
const json = (body: unknown, init: ResponseInit = {}) => new Response(JSON.stringify(body), { status: 200, ...init })

const fetchMock = vi.fn<typeof fetch>()
beforeEach(() => {
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
  vi.stubEnv('NEXT_PUBLIC_DEMO', '')
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

const reply = (data: OtpPlanResponse) => fetchMock.mockImplementation(async () => json(data))
const search = (opts: Parameters<typeof searchItineraries>[2] = {}) => searchItineraries(A, B, { when: T0, ...opts })

describe('resolvePlanQuery', () => {
  it('traite une date et une heure saisies comme l’heure d’Alger', () => {
    expect(resolvePlanQuery({ date: '2030-01-15', time: '8:05' }, true)).toEqual({
      date: '2030-01-15', time: '08:05', epoch: Date.UTC(2030, 0, 15, 7, 5), arriveBy: true, isNow: false,
    })
  })

  it('convertit un instant absolu, y compris au passage de minuit', () => {
    expect(resolvePlanQuery(Date.UTC(2030, 0, 15, 23, 30))).toMatchObject({ date: '2030-01-16', time: '00:30' })
  })

  it.each([
    ['une heure impossible', { date: '2030-01-15', time: '24:00' }],
    ['une date mal formée', { date: '15/01/2030', time: '08:00' }],
    ['un instant invalide', new Date('nimporte')],
  ])('retombe sur « maintenant » pour %s', (_label, when) => {
    vi.useFakeTimers({ now: T0 })
    try {
      expect(resolvePlanQuery(when)).toMatchObject({ epoch: T0, time: '10:00', isNow: true })
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('searchItineraries — pannes', () => {
  it.each([
    ['429', new Response('{}', { status: 429, headers: { 'Retry-After': '7' } }), 'busy'],
    ['503 « busy »', json({ error: 'OTP busy' }, { status: 503 }), 'busy'],
    ['504', new Response('', { status: 504 }), 'timeout'],
    ['500', new Response('erreur', { status: 500 }), 'otpUnavailable'],
    ['200 illisible', new Response('<html>', { status: 200 }), 'otpUnavailable'],
  ])('HTTP %s : erreur typée et réessayable, aucun trajet', async (_label, response, kind) => {
    fetchMock.mockResolvedValue(response)
    const outcome = await search()
    expect(outcome).toMatchObject({ status: 'error', error: { kind } })
    if (outcome.status === 'error') expect(isRetryablePlanError(outcome.error)).toBe(true)
  })

  it('n’invente aucun trajet quand le réseau échoue', async () => {
    fetchMock.mockRejectedValue(new TypeError('réseau coupé'))
    expect(await search()).toMatchObject({ status: 'error', error: { kind: 'otpUnavailable' } })
  })

  it('une annulation ne produit aucun message', async () => {
    const ctrl = new AbortController()
    ctrl.abort()
    fetchMock.mockRejectedValue(new DOMException('annulé', 'AbortError'))
    const outcome = await search({ signal: ctrl.signal })
    expect(outcome).toMatchObject({ status: 'error', error: { kind: 'aborted' } })
    if (outcome.status === 'error') {
      expect(describePlanError(outcome.error)).toBe('')
      expect(isRetryablePlanError(outcome.error)).toBe(false)
    }
  })
})

describe('searchItineraries — réponses d’OTP', () => {
  it.each([
    ['NO_TRANSIT_TIMES', undefined, { kind: 'noPath', reason: 'noTransitTimes' }],
    ['LOCATION_NOT_ACCESSIBLE', ['FROM_PLACE'], { kind: 'noPath', reason: 'tooFar', side: 'from' }],
    ['NO_STOPS_IN_RANGE', undefined, { kind: 'noPath', reason: 'tooFar', side: 'both' }],
    ['OUTSIDE_SERVICE_AREA', ['TO_PLACE'], { kind: 'outsideArea', side: 'to' }],
  ])('%s est qualifié sans requête de repli', async (message, missing, expected) => {
    reply({ plan: { itineraries: [] }, error: { id: 1, msg: 'x', message, missing } })
    expect(await search()).toMatchObject({ status: 'error', error: expected })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('une marche courte sans aucun transport est la réponse, à l’heure demandée', async () => {
    reply({ ...noPath, plan: { itineraries: [itinerary([leg('WALK', 0, 30)])] } })
    const outcome = await search()
    expect(outcome).toMatchObject({ status: 'ok', notice: 'walkOnly', query: { epoch: T0 } })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('une marche de 3 h n’est jamais proposée', async () => {
    reply({ ...noPath, plan: { itineraries: [itinerary([leg('WALK', 0, 180)])] } })
    const outcome = await search({ nightFallback: false })
    expect(outcome.status).toBe('error')
    if (outcome.status === 'error') expect(outcome.error.walkFallback).toBeUndefined()
  })

  it('une panne pendant le repli n’est pas présentée comme « aucun trajet »', async () => {
    fetchMock.mockResolvedValueOnce(json(noPath)).mockRejectedValue(new TypeError('réseau coupé'))
    expect(await search()).toMatchObject({ status: 'error', error: { kind: 'otpUnavailable' } })
  })

  it('garde un seul exemplaire d’un même trajet : celui qui arrive le premier', async () => {
    reply(plan(itinerary([bus(10, 20)]), itinerary([bus(2, 20)]), itinerary([bus(25, 20)])))
    const outcome = await search()
    expect(outcome.status).toBe('ok')
    if (outcome.status === 'ok') {
      expect(outcome.itineraries.map((i) => i.startTime)).toEqual([T0 + 2 * MIN])
    }
  })

  it('montre quatre trajets au plus, par ordre d’arrivée', async () => {
    reply(plan(...[5, 3, 1, 4, 2].map((n) => itinerary([bus(0, 10 * n, `TEST-${n}`)]))))
    const outcome = await search()
    if (outcome.status !== 'ok') throw new Error('ok attendu')
    expect(outcome.itineraries.map((i) => i.duration / 60)).toEqual([10, 20, 30, 40])
  })

  it('remplace « Origin » et « Destination » par les noms saisis', async () => {
    const it0 = itinerary([bus(0, 10)])
    it0.legs[0].from.name = 'Origin'
    it0.legs[0].to.name = 'Destination'
    reply(plan(it0))
    const outcome = await search()
    if (outcome.status !== 'ok') throw new Error('ok attendu')
    expect(outcome.itineraries[0].legs[0].from.name).toBe(A.name)
    expect(outcome.itineraries[0].legs[0].to.name).toBe(B.name)
  })

  it('additionne les tarifs d’OTP, un ticket par montée', async () => {
    const product = (cents: number) => ({ id: 'ticket-fictif', amount: { cents } })
    reply(plan(itinerary([bus(0, 10, 'TEST-1'), bus(12, 10, 'TEST-2')], {
      fare: { legProducts: [
        { legIndices: [0], products: [product(3000)] },
        { legIndices: [1], products: [product(2000)] },
      ] },
    })))
    const outcome = await search()
    if (outcome.status !== 'ok') throw new Error('ok attendu')
    expect(outcome.itineraries[0].fareDzd).toBe(50)
  })

  it('ne recompte pas le ticket lors d’un changement de branche du métro à quai', async () => {
    const quai = { name: 'Quai fictif', stopId: 'test:QUAI', lat: 36.75, lon: 3.05 }
    const metro = (start: number, extra: Partial<OtpLeg>) =>
      leg('SUBWAY', start, 5, { routeId: 'test:M-TEST', routeShortName: 'M-TEST', ...extra })
    reply(plan(itinerary([metro(0, { to: quai }), metro(8, { from: quai })], {
      fare: { legProducts: [0, 1].map((i) => ({ legIndices: [i], products: [{ id: 't', amount: { cents: 5000 } }] })) },
    })))
    const outcome = await search()
    if (outcome.status !== 'ok') throw new Error('ok attendu')
    expect(outcome.itineraries[0].fareDzd).toBe(50)
  })
})

describe('itineraryFareDzd', () => {
  it('ne donne jamais de total partiel', () => {
    const known = bus(0, 10, 'TEST-1', { fareDzd: 30 })
    const unknown = bus(12, 10, 'TEST-INCONNUE')
    expect(itineraryFareDzd(itinerary([known, unknown]))).toBeNull()
  })

  it('n’a pas de tarif pour un trajet entièrement à pied', () => {
    expect(itineraryFareDzd(itinerary([leg('WALK', 0, 10)]))).toBeUndefined()
  })
})

describe('rankItineraries et itineraryBadges', () => {
  const early = itinerary([bus(0, 20)])
  const late = itinerary([bus(10, 20)])

  it('classe par arrivée, ou par départ le plus tard en « arriver avant »', () => {
    expect(rankItineraries([late, early])).toEqual([early, late])
    expect(rankItineraries([early, late], true)).toEqual([late, early])
  })

  it('n’attribue aucun qualificatif à un trajet seul ni à une égalité', () => {
    expect(itineraryBadges([early])).toEqual([null])
    expect(itineraryBadges([early, itinerary([bus(0, 20, 'TEST-2')])])).toEqual([null, null])
  })

  it('ne dit « le moins cher » que si tous les tarifs sont connus', () => {
    const paid = (fareDzd: number | null) => ({ ...itinerary([bus(0, 20)]), fareDzd })
    expect(itineraryBadges([paid(50), paid(30)])).toEqual([null, 'cheapest'])
    expect(itineraryBadges([paid(null), paid(30)])).toEqual([null, null])
  })
})

describe('formats et tracés', () => {
  it('formate les distances', () => {
    expect(formatDistance(349.6, 'fr')).toBe('350 m')
    expect(formatDistance(1500, 'fr')).toBe('1,5 km')
    expect(formatDistance(2000, 'en')).toBe('2 km')
  })

  it('formate les durées', () => {
    expect(formatDuration(20, 'fr')).toBe('< 1 min')
    expect(formatDuration(3600, 'fr')).toBe('1 h')
    expect(formatDuration(3900, 'fr')).toBe('1 h 5 min')
  })

  it('décode ce qu’il encode, coordonnées négatives comprises', () => {
    const coords: [number, number][] = [[3.05891, 36.77538], [-0.12345, -12.54321]]
    expect(decodePolyline(encodePolyline(coords))).toEqual(coords)
    expect(decodePolyline('')).toEqual([])
  })

  it('hors mode démo, ne fabrique aucun trajet', () => {
    expect(mockPlanTrip(A, B)).toMatchObject({ plan: { itineraries: [] }, error: { message: 'DEMO_DISABLED' } })
  })
})
