import * as THREE from 'three'
import type { OceanController } from '../ocean/OceanController'

export interface BuoyancyProxyOptions {
  length: number
  width: number
  height: number
  draft: number
  stations: number
  beamShape?: 'ellipse' | 'box'
  /** Optional hull half-beam samples extracted from the rendered mesh. */
  sectionProfile?: BuoyancySectionProfile[]
  /** Filled low-poly cells derived from the actual hull mesh. */
  volumeCells?: BuoyancyVolumeCell[]
}

export interface BuoyancySectionProfile {
  x: number
  halfBeam: number
}

export interface BuoyancyVolumeCell {
  center: THREE.Vector3
  size: THREE.Vector3
  volume: number
}

interface HullTriangle {
  a: THREE.Vector3
  b: THREE.Vector3
  c: THREE.Vector3
  minX: number
  maxX: number
  minY: number
  maxY: number
}

export interface BuoyancySample {
  displacedVolume: number
  centerOfBuoyancy: THREE.Vector3
  contactStrength: number
  forcePoints: BuoyancyForcePoint[]
}

/** A low-poly proxy cell used to apply buoyancy at its local displacement center. */
export interface BuoyancyForcePoint {
  id: number
  position: THREE.Vector3
  displacedVolume: number
}

interface Station {
  x: number
  halfBeam: number
  keelY: number
  deckY: number
}

/**
 * Produces a low-poly hull outline from the visible model at registration time.
 * Only vertices around the waterline are considered, so masts and deck fittings
 * cannot inflate the displacement proxy.
 */
export function deriveBuoyancySectionProfile(
  source: THREE.Object3D,
  referenceRoot: THREE.Object3D,
  options: BuoyancyProxyOptions,
): BuoyancySectionProfile[] | undefined {
  const stationCount = Math.max(3, options.stations)
  const halfLength = options.length * 0.5
  const bins = Array.from({ length: stationCount }, () => ({ maxBeam: 0, count: 0 }))
  const rootInverse = new THREE.Matrix4()
  const worldPoint = new THREE.Vector3()
  const localPoint = new THREE.Vector3()
  const waterlineCeiling = Math.max(0.5, options.width * 0.16)

  referenceRoot.updateWorldMatrix(true, false)
  source.updateWorldMatrix(true, true)
  rootInverse.copy(referenceRoot.matrixWorld).invert()
  source.traverse((child) => {
    if (!(child instanceof THREE.Mesh)) return
    const position = child.geometry.getAttribute('position')
    if (!(position instanceof THREE.BufferAttribute)) return
    for (let index = 0; index < position.count; index += 1) {
      worldPoint.fromBufferAttribute(position, index).applyMatrix4(child.matrixWorld)
      localPoint.copy(worldPoint).applyMatrix4(rootInverse)
      if (localPoint.y < -options.draft - 0.35 || localPoint.y > waterlineCeiling) continue
      const normalizedX = (localPoint.x + halfLength) / Math.max(options.length, 0.001)
      const binIndex = THREE.MathUtils.clamp(Math.round(normalizedX * (stationCount - 1)), 0, stationCount - 1)
      const bin = bins[binIndex]!
      bin.maxBeam = Math.max(bin.maxBeam, Math.abs(localPoint.z))
      bin.count += 1
    }
  })

  if (bins.reduce((total, bin) => total + bin.count, 0) < stationCount * 3) return undefined
  const fallback = createStations(options)
  const maximumBeam = options.width * 0.5
  const raw = bins.map((bin, index) => {
    const expected = fallback[index]!.halfBeam
    return bin.count > 0 ? THREE.MathUtils.clamp(bin.maxBeam, maximumBeam * 0.08, maximumBeam) : expected
  })
  const smoothed = raw.map((value, index) => {
    const previous = raw[Math.max(0, index - 1)]!
    const next = raw[Math.min(raw.length - 1, index + 1)]!
    return (previous + value * 2 + next) * 0.25
  })

  return smoothed.map((halfBeam, index) => ({
    x: THREE.MathUtils.lerp(-halfLength, halfLength, index / (stationCount - 1)),
    halfBeam,
  }))
}

/**
 * Voxelizes the watertight portion of a rendered hull once at load time.
 * The cells are later clipped against the live FFT surface, providing a
 * mesh-derived displacement volume without per-frame triangle traversal.
 */
export function deriveMeshBuoyancyVolume(
  source: THREE.Object3D,
  referenceRoot: THREE.Object3D,
  options: BuoyancyProxyOptions,
  resolution: { x: number; y: number; z: number },
): BuoyancyVolumeCell[] | undefined {
  const triangles = collectHullTriangles(source, referenceRoot, options)
  if (triangles.length < 12) return undefined

  const countX = Math.max(3, resolution.x)
  const countY = Math.max(2, resolution.y)
  const countZ = Math.max(2, resolution.z)
  const size = new THREE.Vector3(options.length / countX, options.height / countY, options.width / countZ)
  const cells: BuoyancyVolumeCell[] = []
  const startX = -options.length * 0.5 + size.x * 0.5
  const startY = -options.draft + size.y * 0.5
  const startZ = -options.width * 0.5 + size.z * 0.5
  const point = new THREE.Vector3()

  for (let ix = 0; ix < countX; ix += 1) {
    for (let iy = 0; iy < countY; iy += 1) {
      for (let iz = 0; iz < countZ; iz += 1) {
        point.set(startX + ix * size.x, startY + iy * size.y, startZ + iz * size.z)
        if (!isPointInsideHull(point, triangles, options.width)) continue
        cells.push({ center: point.clone(), size: size.clone(), volume: size.x * size.y * size.z })
      }
    }
  }

  return cells.length >= Math.max(8, countX) ? cells : undefined
}

export class BuoyancyProxy {
  readonly staticDisplacementVolume: number
  readonly fullDisplacementVolume: number

  private readonly stations: Station[]
  private readonly tempCenter = new THREE.Vector3()
  private readonly tempWorld = new THREE.Vector3()
  private readonly tempInverse = new THREE.Matrix4()

  constructor(readonly options: BuoyancyProxyOptions) {
    this.stations = createStations(options)
    this.staticDisplacementVolume = this.displacementAtDraft(options.draft)
    this.fullDisplacementVolume = this.displacementAtDraft(options.height)
  }

  displacementAtDraft(draft: number): number {
    const options = this.options
    const submergedDepth = THREE.MathUtils.clamp(draft, 0, options.height)
    if (options.volumeCells?.length) {
      const waterY = submergedDepth - options.draft
      return options.volumeCells.reduce((sum, cell) => {
        const bottom = cell.center.y - cell.size.y * 0.5
        return sum + cell.volume * THREE.MathUtils.clamp((waterY - bottom) / cell.size.y, 0, 1)
      }, 0)
    }

    let volume = 0
    for (let i = 0; i < this.stations.length - 1; i += 1) {
      const a = this.stations[i]!
      const b = this.stations[i + 1]!
      const halfBeam = (a.halfBeam + b.halfBeam) * 0.5
      volume += submergedSectionArea(halfBeam, options.height, submergedDepth, options.beamShape) * (b.x - a.x)
    }
    return volume
  }

  sample(root: THREE.Object3D, ocean: Pick<OceanController, 'sampleSurfaceAt'>): BuoyancySample {
    root.updateMatrixWorld()
    this.tempCenter.setFromMatrixPosition(root.matrixWorld)
    this.tempInverse.copy(root.matrixWorld).invert()
    if (this.options.volumeCells?.length) return this.sampleVolumeCells(root, ocean)

    let displacedVolume = 0
    let weightedX = 0
    let weightedY = 0
    let weightedZ = 0
    let contactStrength = 0
    const forcePoints: BuoyancyForcePoint[] = []

    for (let i = 0; i < this.stations.length - 1; i += 1) {
      const a = this.stations[i]!
      const b = this.stations[i + 1]!
      const segmentLength = b.x - a.x
      const centerX = (a.x + b.x) * 0.5
      const halfBeam = (a.halfBeam + b.halfBeam) * 0.5
      const keelY = (a.keelY + b.keelY) * 0.5
      const deckY = (a.deckY + b.deckY) * 0.5

      // Splitting each longitudinal station into port/starboard cells lets the
      // optional rigid-body path receive a physically meaningful roll moment.
      for (const side of [-1, 1]) {
        const localZ = side * halfBeam * 0.58
        this.tempWorld.set(centerX, 0, localZ).applyMatrix4(root.matrixWorld)
        const waterHeight = ocean.sampleSurfaceAt(this.tempWorld.x, this.tempWorld.z).height
        const localWaterY = worldPointToLocalY(this.tempWorld.x, waterHeight, this.tempWorld.z, this.tempInverse)
        const submergedDepth = THREE.MathUtils.clamp(localWaterY - keelY, 0, deckY - keelY)
        if (submergedDepth <= 0) continue

        const fraction = submergedDepth / Math.max(deckY - keelY, 0.001)
        const sectionArea = submergedSectionArea(halfBeam, deckY - keelY, submergedDepth, this.options.beamShape) * 0.5
        const volume = sectionArea * segmentLength
        const localBuoyancyY = keelY + submergedDepth * centerOfAreaRatio(fraction, this.options.beamShape)

        this.tempWorld.set(centerX, localBuoyancyY, localZ).applyMatrix4(root.matrixWorld)
        const position = this.tempWorld.clone()
        forcePoints.push({ id: i * 2 + (side > 0 ? 1 : 0), position, displacedVolume: volume })
        displacedVolume += volume
        weightedX += position.x * volume
        weightedY += position.y * volume
        weightedZ += position.z * volume
        contactStrength += 4 * fraction * (1 - fraction) * halfBeam * segmentLength
      }
    }

    if (displacedVolume <= 0) {
      return {
        displacedVolume: 0,
        centerOfBuoyancy: this.tempCenter.clone(),
        contactStrength: 0,
        forcePoints,
      }
    }

    return {
      displacedVolume,
      centerOfBuoyancy: new THREE.Vector3(
        weightedX / displacedVolume,
        weightedY / displacedVolume,
        weightedZ / displacedVolume,
      ),
      contactStrength,
      forcePoints,
    }
  }

  private sampleVolumeCells(root: THREE.Object3D, ocean: Pick<OceanController, 'sampleSurfaceAt'>): BuoyancySample {
    let displacedVolume = 0
    let weightedX = 0
    let weightedY = 0
    let weightedZ = 0
    let contactStrength = 0
    const forcePoints: BuoyancyForcePoint[] = []

    for (const [index, cell] of (this.options.volumeCells ?? []).entries()) {
      this.tempWorld.copy(cell.center).applyMatrix4(root.matrixWorld)
      const waterHeight = ocean.sampleSurfaceAt(this.tempWorld.x, this.tempWorld.z).height
      const localWaterY = worldPointToLocalY(this.tempWorld.x, waterHeight, this.tempWorld.z, this.tempInverse)
      const bottom = cell.center.y - cell.size.y * 0.5
      const fraction = THREE.MathUtils.clamp((localWaterY - bottom) / Math.max(cell.size.y, 0.001), 0, 1)
      const volume = cell.volume * fraction
      const localBuoyancyY = bottom + cell.size.y * fraction * 0.5
      this.tempWorld.set(cell.center.x, localBuoyancyY, cell.center.z).applyMatrix4(root.matrixWorld)
      const position = this.tempWorld.clone()
      forcePoints.push({ id: index, position, displacedVolume: volume })
      if (volume <= 0) continue
      displacedVolume += volume
      weightedX += position.x * volume
      weightedY += position.y * volume
      weightedZ += position.z * volume
      contactStrength += 4 * fraction * (1 - fraction) * cell.size.x * cell.size.z
    }

    if (displacedVolume <= 0) {
      return { displacedVolume: 0, centerOfBuoyancy: this.tempCenter.clone(), contactStrength: 0, forcePoints }
    }
    return {
      displacedVolume,
      centerOfBuoyancy: new THREE.Vector3(weightedX / displacedVolume, weightedY / displacedVolume, weightedZ / displacedVolume),
      contactStrength,
      forcePoints,
    }
  }
}

function createStations(options: BuoyancyProxyOptions): Station[] {
  const stationCount = Math.max(3, options.stations)
  const stations: Station[] = []
  const halfLength = options.length * 0.5
  const keelY = -options.draft
  const deckY = options.height - options.draft
  for (let i = 0; i < stationCount; i += 1) {
    const t = stationCount === 1 ? 0.5 : i / (stationCount - 1)
    const x = THREE.MathUtils.lerp(-halfLength, halfLength, t)
    const bowFade = Math.sin(Math.PI * t)
    const derivedHalfBeam = options.sectionProfile?.[i]?.halfBeam
    const halfBeam = derivedHalfBeam ?? options.width * 0.5 * THREE.MathUtils.clamp(Math.pow(bowFade, 0.38), 0.12, 1)
    stations.push({ x, halfBeam, keelY, deckY })
  }
  return stations
}

function collectHullTriangles(source: THREE.Object3D, referenceRoot: THREE.Object3D, options: BuoyancyProxyOptions): HullTriangle[] {
  const triangles: HullTriangle[] = []
  const rootInverse = new THREE.Matrix4()
  const worldA = new THREE.Vector3()
  const worldB = new THREE.Vector3()
  const worldC = new THREE.Vector3()
  const a = new THREE.Vector3()
  const b = new THREE.Vector3()
  const c = new THREE.Vector3()
  const waterlineCeiling = Math.max(0.5, options.width * 0.16)
  referenceRoot.updateWorldMatrix(true, false)
  source.updateWorldMatrix(true, true)
  rootInverse.copy(referenceRoot.matrixWorld).invert()

  source.traverse((child) => {
    if (!(child instanceof THREE.Mesh)) return
    const position = child.geometry.getAttribute('position')
    if (!(position instanceof THREE.BufferAttribute)) return
    const index = child.geometry.getIndex()
    const triangleCount = index ? Math.floor(index.count / 3) : Math.floor(position.count / 3)
    for (let triangleIndex = 0; triangleIndex < triangleCount; triangleIndex += 1) {
      const offset = triangleIndex * 3
      const ia = index ? index.getX(offset) : offset
      const ib = index ? index.getX(offset + 1) : offset + 1
      const ic = index ? index.getX(offset + 2) : offset + 2
      worldA.fromBufferAttribute(position, ia).applyMatrix4(child.matrixWorld)
      worldB.fromBufferAttribute(position, ib).applyMatrix4(child.matrixWorld)
      worldC.fromBufferAttribute(position, ic).applyMatrix4(child.matrixWorld)
      a.copy(worldA).applyMatrix4(rootInverse)
      b.copy(worldB).applyMatrix4(rootInverse)
      c.copy(worldC).applyMatrix4(rootInverse)
      const minimumY = Math.min(a.y, b.y, c.y)
      const maximumY = Math.max(a.y, b.y, c.y)
      if (maximumY < -options.draft - 0.45 || minimumY > waterlineCeiling) continue
      triangles.push({
        a: a.clone(), b: b.clone(), c: c.clone(),
        minX: Math.min(a.x, b.x, c.x), maxX: Math.max(a.x, b.x, c.x),
        minY: minimumY, maxY: maximumY,
      })
    }
  })
  return triangles
}

function isPointInsideHull(point: THREE.Vector3, triangles: HullTriangle[], hullWidth: number): boolean {
  const origin = new THREE.Vector3(point.x, point.y, -hullWidth * 0.5 - 1)
  const direction = new THREE.Vector3(0, 0, 1)
  const ray = new THREE.Ray(origin, direction)
  const hits: number[] = []
  const hit = new THREE.Vector3()
  for (const triangle of triangles) {
    if (point.x < triangle.minX - 0.001 || point.x > triangle.maxX + 0.001) continue
    if (point.y < triangle.minY - 0.001 || point.y > triangle.maxY + 0.001) continue
    if (!ray.intersectTriangle(triangle.a, triangle.b, triangle.c, false, hit)) continue
    hits.push(hit.z)
  }
  hits.sort((left, right) => left - right)
  let distinctHits = 0
  let previous = Number.NEGATIVE_INFINITY
  for (const value of hits) {
    if (Math.abs(value - previous) <= 0.0005) continue
    distinctHits += 1
    previous = value
  }
  return distinctHits % 2 === 1
}

function submergedSectionArea(
  halfBeam: number,
  height: number,
  submergedDepth: number,
  shape: BuoyancyProxyOptions['beamShape'] = 'ellipse',
): number {
  const depth = THREE.MathUtils.clamp(submergedDepth, 0, height)
  if (shape === 'box') return halfBeam * 2 * depth

  const verticalRadius = height * 0.5
  const waterY = -verticalRadius + depth
  const clampedY = THREE.MathUtils.clamp(waterY, -verticalRadius, verticalRadius)
  const normalizedY = clampedY / verticalRadius
  const segment =
    normalizedY * Math.sqrt(Math.max(0, 1 - normalizedY * normalizedY)) +
    Math.asin(normalizedY) +
    Math.PI / 2
  return halfBeam * verticalRadius * segment
}

function centerOfAreaRatio(
  fraction: number,
  shape: BuoyancyProxyOptions['beamShape'] = 'ellipse',
): number {
  if (shape === 'box') return 0.5
  return THREE.MathUtils.clamp(0.42 + fraction * 0.18, 0.35, 0.58)
}

function worldPointToLocalY(worldX: number, worldY: number, worldZ: number, inverseMatrixWorld: THREE.Matrix4): number {
  return new THREE.Vector3(worldX, worldY, worldZ).applyMatrix4(inverseMatrixWorld).y
}
