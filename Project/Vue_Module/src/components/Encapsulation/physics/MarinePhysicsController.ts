import * as THREE from 'three'
import RAPIER from '@dimforge/rapier3d-compat'
import type { Updatable } from '../engine/GameEngine'
import type { OceanController } from '../ocean/OceanController'
import { BuoyancyProxy, type BuoyancyProxyOptions } from './BuoyancyProxy'

const FIXED_STEP = 1 / 60
const MAX_STEPS_PER_FRAME = 4
const GRAVITY = 9.81
const SEA_WATER_DENSITY = 1025
const BODY_LINEAR_DAMPING = 0.08
const WATERLINE_MARGIN = 0.2

type SurfaceSampler = Pick<OceanController, 'sampleSurfaceAt'>
type MarineAttitudeMode = 'visual' | 'rigidBody'

interface VesselWaterlineClearance {
  deck: readonly THREE.Vector3[]
  propeller: readonly THREE.Vector3[]
}

export interface MarineRigidBodyOptions {
  id: string
  root: THREE.Object3D
  proxy: BuoyancyProxyOptions
  massKg?: number
  uprightStability?: number
  attitudeResponse?: number
  maxPitchDegrees?: number
  maxRollDegrees?: number
  attitudeMode?: MarineAttitudeMode
  targetDraft?: number | (() => number)
  draftHoldStrength?: number
  /** Hydrodynamic response rate in s^-1. Lower values represent heavier vessels. */
  buoyancyResponse?: number
  /** Waterline-following rate in s^-1; kept lower than wave frequency for heavy hulls. */
  waterlineResponse?: number
  /** Added roll/pitch damping scaled by vessel mass. */
  angularDamping?: number
  targetSpeed?: () => number
  targetHeading?: () => number
  maxVerticalSpeed?: () => number
  waterlineClearance?: VesselWaterlineClearance
  isActive?: () => boolean
  onMotion?: (speed: number, depth: number) => void
  onWaterContact?: (contact: VesselWaterContact) => void
}

export interface VesselWaterContact {
  strength: number
  speed: number
  impactSpeed: number
  delta: number
}

interface MarineBody {
  id: string
  root: THREE.Object3D
  body: RAPIER.RigidBody
  collider: RAPIER.Collider
  proxy: BuoyancyProxy
  mass: number
  uprightStability: number
  attitudeResponse: number
  maxPitch: number
  maxRoll: number
  attitudeMode: MarineAttitudeMode
  targetDraft: number | (() => number)
  draftHoldStrength: number
  buoyancyResponse: number
  waterlineResponse: number
  angularDamping: number
  smoothedPitch: number
  smoothedRoll: number
  smoothedDisplacedVolume: number
  smoothedCenterOfBuoyancy: THREE.Vector3
  smoothedWaterHeight: number
  targetSpeed?: () => number
  targetHeading?: () => number
  maxVerticalSpeed?: () => number
  waterlineClearance?: VesselWaterlineClearance
  isActive?: () => boolean
  onMotion?: (speed: number, depth: number) => void
  onWaterContact?: (contact: VesselWaterContact) => void
}

export class MarinePhysicsController implements Updatable {
  private accumulator = 0
  private readonly world: RAPIER.World
  private readonly bodies = new Map<string, MarineBody>()
  private readonly tempVector = new THREE.Vector3()
  private readonly tempVector2 = new THREE.Vector3()
  private readonly tempQuaternion = new THREE.Quaternion()

  static async create(ocean: SurfaceSampler): Promise<MarinePhysicsController> {
    await RAPIER.init()
    return new MarinePhysicsController(ocean)
  }

  private constructor(private readonly ocean: SurfaceSampler) {
    this.world = new RAPIER.World({ x: 0, y: 0, z: 0 })
    this.world.timestep = FIXED_STEP
  }

  registerVessel(options: MarineRigidBodyOptions): void {
    this.unregister(options.id)
    options.root.updateMatrixWorld()
    const proxy = new BuoyancyProxy(options.proxy)
    const estimatedMass = proxy.staticDisplacementVolume * SEA_WATER_DENSITY
    const mass = Math.max(options.massKg ?? estimatedMass, 1)
    const position = options.root.getWorldPosition(new THREE.Vector3())
    const waterAtSpawn = this.ocean.sampleSurfaceAt(position.x, position.z).height
    const initialTargetDraft = resolveTargetDraft(options.targetDraft ?? options.proxy.draft)
    const spawnY = waterAtSpawn * waveFollowing(initialTargetDraft - options.proxy.draft) + options.proxy.draft - initialTargetDraft
    const attitudeMode = options.attitudeMode ?? 'visual'
    const quaternion = options.root.getWorldQuaternion(new THREE.Quaternion())
    const bodyDesc = RAPIER.RigidBodyDesc.dynamic()
      .setTranslation(position.x, Number.isFinite(spawnY) ? spawnY : position.y, position.z)
      .setRotation({
        x: quaternion.x,
        y: quaternion.y,
        z: quaternion.z,
        w: quaternion.w,
      })
      .setLinearDamping(BODY_LINEAR_DAMPING)
      .setAngularDamping(0.28)
      .enabledRotations(attitudeMode === 'rigidBody', true, attitudeMode === 'rigidBody')
    const body = this.world.createRigidBody(bodyDesc)
    const targetSpeed = options.targetSpeed?.() ?? 0
    const forward = new THREE.Vector3(1, 0, 0).applyQuaternion(quaternion)
    body.setLinvel({ x: forward.x * targetSpeed, y: 0, z: forward.z * targetSpeed }, true)

    const colliderDesc = RAPIER.ColliderDesc.cuboid(
      options.proxy.length * 0.5,
      options.proxy.height * 0.5,
      options.proxy.width * 0.5,
    )
      .setTranslation(0, options.proxy.height * 0.5 - options.proxy.draft, 0)
      .setMass(mass)
      .setRestitution(0.05)
      .setFriction(0.7)
    const collider = this.world.createCollider(colliderDesc, body)

    this.bodies.set(options.id, {
      id: options.id,
      root: options.root,
      body,
      collider,
      proxy,
      mass,
      uprightStability: options.uprightStability ?? 1,
      attitudeResponse: options.attitudeResponse ?? 0,
      maxPitch: THREE.MathUtils.degToRad(options.maxPitchDegrees ?? 0),
      maxRoll: THREE.MathUtils.degToRad(options.maxRollDegrees ?? 0),
      attitudeMode,
      targetDraft: options.targetDraft ?? options.proxy.draft,
      draftHoldStrength: options.draftHoldStrength ?? 0,
      buoyancyResponse: options.buoyancyResponse ?? 3.2,
      waterlineResponse: options.waterlineResponse ?? options.buoyancyResponse ?? 3.2,
      angularDamping: options.angularDamping ?? 42,
      smoothedPitch: 0,
      smoothedRoll: 0,
      smoothedDisplacedVolume: proxy.displacementAtDraft(initialTargetDraft),
      smoothedCenterOfBuoyancy: new THREE.Vector3(position.x, waterAtSpawn - options.proxy.draft * 0.5, position.z),
      smoothedWaterHeight: waterAtSpawn,
      targetSpeed: options.targetSpeed,
      targetHeading: options.targetHeading,
      maxVerticalSpeed: options.maxVerticalSpeed,
      waterlineClearance: options.waterlineClearance,
      isActive: options.isActive,
      onMotion: options.onMotion,
      onWaterContact: options.onWaterContact,
    })
  }

  unregister(id: string): void {
    const existing = this.bodies.get(id)
    if (!existing) return
    this.world.removeCollider(existing.collider, true)
    this.world.removeRigidBody(existing.body)
    this.bodies.delete(id)
  }

  update(delta: number): void {
    this.accumulator += Math.min(delta, FIXED_STEP * MAX_STEPS_PER_FRAME)
    let steps = 0
    while (this.accumulator >= FIXED_STEP && steps < MAX_STEPS_PER_FRAME) {
      this.step(FIXED_STEP)
      this.accumulator -= FIXED_STEP
      steps += 1
    }
    this.syncObjects()
  }

  dispose(): void {
    for (const id of Array.from(this.bodies.keys())) this.unregister(id)
    this.world.free()
  }

  private step(delta: number): void {
    for (const vessel of this.bodies.values()) {
      if (vessel.isActive?.() === false) {
        this.unregister(vessel.id)
        continue
      }
      // Rapier keeps user forces and torques until they are explicitly cleared.
      vessel.body.resetForces(false)
      vessel.body.resetTorques(false)
      this.applyHydrodynamics(vessel, delta)
      this.applyWaveAttitude(vessel, delta)
    }
    this.world.step()
    for (const vessel of this.bodies.values()) {
      this.limitRigidBodyAttitude(vessel)
      if (vessel.waterlineClearance) this.limitWaterline(vessel.body, vessel.waterlineClearance)
    }
  }

  private applyHydrodynamics(vessel: MarineBody, delta: number): void {
    this.syncRootFromBody(vessel)
    const sample = vessel.proxy.sample(vessel.root, this.ocean)
    const response = 3 + vessel.buoyancyResponse * 3
    vessel.smoothedDisplacedVolume = THREE.MathUtils.damp(vessel.smoothedDisplacedVolume, sample.displacedVolume, response, delta)
    vessel.smoothedCenterOfBuoyancy.lerp(sample.centerOfBuoyancy, 1 - Math.exp(-delta * response))

    const targetDraft = resolveTargetDraft(vessel.targetDraft)
    const targetDepth = targetDraft - vessel.proxy.options.draft
    const displacement = typeof vessel.targetDraft === 'function'
      ? vessel.proxy.displacementAtDraft(Math.max(targetDraft, vessel.proxy.options.draft))
      : vessel.proxy.staticDisplacementVolume
    const gravity = vessel.mass * GRAVITY
    const buoyancy = Math.min(gravity * vessel.smoothedDisplacedVolume / Math.max(displacement, 0.001), 1.65 * gravity)
    vessel.body.addForce({ x: 0, y: -gravity, z: 0 }, true)

    if (sample.displacedVolume > 0) {
      if (vessel.attitudeMode === 'rigidBody') {
        for (const point of sample.forcePoints) {
          const force = buoyancy * point.displacedVolume / sample.displacedVolume
          if (force > 0) vessel.body.addForceAtPoint({ x: 0, y: force, z: 0 }, point.position, true)
        }
      } else {
        vessel.body.addForceAtPoint({ x: 0, y: buoyancy, z: 0 }, vessel.smoothedCenterOfBuoyancy, true)
      }
    }

    const linvel = vessel.body.linvel()
    const angularVelocity = vessel.body.angvel()
    const waterHeight = this.sampleAverageWaterHeight(vessel)
    const relativeHeave = THREE.MathUtils.clamp(
      (waterHeight - vessel.smoothedWaterHeight) * vessel.waterlineResponse,
      -1.2,
      1.2,
    ) * waveFollowing(targetDepth)
    vessel.smoothedWaterHeight = THREE.MathUtils.damp(vessel.smoothedWaterHeight, waterHeight, vessel.waterlineResponse, delta)
    const wet = THREE.MathUtils.clamp(vessel.smoothedDisplacedVolume / Math.max(vessel.proxy.fullDisplacementVolume, 0.001), 0, 1)
    const damping = THREE.MathUtils.lerp(0.18, 1.1, wet)
    let verticalAcceleration = (relativeHeave - linvel.y) * damping
    if (vessel.draftHoldStrength > 0) {
      const error = vessel.smoothedWaterHeight * waveFollowing(targetDepth) - targetDepth - vessel.body.translation().y
      const maxSpeed = vessel.maxVerticalSpeed?.() ?? 2
      const desiredSpeed = THREE.MathUtils.clamp(
        error * Math.sqrt(vessel.draftHoldStrength),
        -maxSpeed,
        maxSpeed,
      )
      verticalAcceleration += THREE.MathUtils.clamp((desiredSpeed - linvel.y) * 2.3, -4.5, 4.5)
    }
    vessel.body.addForce({ x: 0, y: verticalAcceleration * vessel.mass, z: 0 }, true)
    this.applyUprightStability(vessel)

    const speed = this.applyDrive(vessel, wet)
    const dampingScale = THREE.MathUtils.lerp(0.25, 1, wet)
    vessel.body.addTorque({
      x: -angularVelocity.x * vessel.mass * vessel.angularDamping * dampingScale,
      y: -angularVelocity.y * vessel.mass * vessel.proxy.options.length ** 2 * 0.06,
      z: -angularVelocity.z * vessel.mass * vessel.angularDamping * dampingScale,
    }, true)
    if (sample.contactStrength > 0) {
      vessel.onWaterContact?.({
        strength: sample.contactStrength,
        speed,
        impactSpeed: Math.max(0, relativeHeave - linvel.y),
        delta,
      })
    }
  }

  private sampleAverageWaterHeight(vessel: MarineBody): number {
    const translation = vessel.body.translation()
    const rotation = vessel.body.rotation()
    this.tempQuaternion.set(rotation.x, rotation.y, rotation.z, rotation.w)
    const forward = new THREE.Vector3(1, 0, 0).applyQuaternion(this.tempQuaternion).normalize()
    const right = new THREE.Vector3(0, 0, 1).applyQuaternion(this.tempQuaternion).normalize()
    const center = new THREE.Vector3(translation.x, translation.y, translation.z)
    const halfLength = vessel.proxy.options.length * 0.5
    const halfWidth = vessel.proxy.options.width * 0.5

    const sampleAt = (longitudinal: number, lateral: number): number => {
      const x = center.x + forward.x * longitudinal + right.x * lateral
      const z = center.z + forward.z * longitudinal + right.z * lateral
      return this.ocean.sampleSurfaceAt(x, z).height
    }

    return (
      sampleAt(0, 0) * 0.24 +
      sampleAt(halfLength * 0.62, 0) * 0.14 +
      sampleAt(-halfLength * 0.62, 0) * 0.14 +
      sampleAt(halfLength * 0.28, 0) * 0.1 +
      sampleAt(-halfLength * 0.28, 0) * 0.1 +
      sampleAt(0, halfWidth * 0.85) * 0.09 +
      sampleAt(0, -halfWidth * 0.85) * 0.09 +
      sampleAt(halfLength * 0.28, halfWidth * 0.55) * 0.05 +
      sampleAt(-halfLength * 0.28, -halfWidth * 0.55) * 0.05
    )
  }

  private applyUprightStability(vessel: MarineBody): void {
    const rotation = vessel.body.rotation()
    this.tempQuaternion.set(rotation.x, rotation.y, rotation.z, rotation.w)
    const up = this.tempVector.set(0, 1, 0).applyQuaternion(this.tempQuaternion).normalize()
    const upDot = THREE.MathUtils.clamp(up.y, -1, 1)

    if (upDot < -0.15) {
      const forward = this.tempVector2.set(1, 0, 0).applyQuaternion(this.tempQuaternion)
      const yaw = Math.atan2(-forward.z, forward.x)
      vessel.body.setRotation(
        {
          x: 0,
          y: Math.sin(yaw * 0.5),
          z: 0,
          w: Math.cos(yaw * 0.5),
        },
        true,
      )
      vessel.body.setAngvel({ x: 0, y: 0, z: 0 }, true)
      return
    }

    const correctionAxis = this.tempVector2.set(-up.z, 0, up.x)
    const tilt = Math.acos(upDot)
    if (correctionAxis.lengthSq() <= 0.000001 || tilt <= 0.001) return
    correctionAxis.normalize()
    const torque = vessel.mass * vessel.uprightStability * 38 * THREE.MathUtils.clamp(tilt, 0, 0.45)
    vessel.body.addTorque(
      {
        x: correctionAxis.x * torque,
        y: 0,
        z: correctionAxis.z * torque,
      },
      true,
    )
  }

  private applyDrive(vessel: MarineBody, wet: number): number {
    const rotation = vessel.body.rotation()
    this.tempQuaternion.set(rotation.x, rotation.y, rotation.z, rotation.w)
    const forward = this.tempVector.set(1, 0, 0).applyQuaternion(this.tempQuaternion)
    forward.y = 0
    forward.normalize()
    const right = this.tempVector2.set(-forward.z, 0, forward.x)
    const velocity = vessel.body.linvel()
    const forwardSpeed = forward.x * velocity.x + forward.z * velocity.z
    const sidewaysSpeed = right.x * velocity.x + right.z * velocity.z
    const alongDrag = (speed: number) => speed * wet * (0.055 + Math.abs(speed) * 0.012)
    const sideForce = -vessel.mass * sidewaysSpeed * wet * (0.9 + Math.abs(sidewaysSpeed) * 0.22)
    const targetSpeed = vessel.targetSpeed?.()
    let forwardAcceleration = -alongDrag(forwardSpeed)
    if (targetSpeed !== undefined) {
      const acceleration = (targetSpeed - forwardSpeed) * 0.85
      const thrust = acceleration + alongDrag(targetSpeed) + targetSpeed * BODY_LINEAR_DAMPING
      forwardAcceleration += THREE.MathUtils.clamp(thrust, -11, 11) * THREE.MathUtils.smoothstep(wet, 0, 0.28)
    }
    vessel.body.addForce({
      x: forward.x * vessel.mass * forwardAcceleration + right.x * sideForce,
      y: 0,
      z: forward.z * vessel.mass * forwardAcceleration + right.z * sideForce,
    }, true)

    const targetHeading = vessel.targetHeading?.()
    if (targetHeading !== undefined) {
      const currentHeading = Math.atan2(-forward.z, forward.x)
      const headingError = Math.atan2(Math.sin(targetHeading - currentHeading), Math.cos(targetHeading - currentHeading))
      const maxRate = THREE.MathUtils.degToRad(vessel.proxy.options.length < 10 ? 60 : 5)
      const desiredRate = THREE.MathUtils.clamp(headingError * 1.6, -maxRate, maxRate)
      const inertia = vessel.mass * (vessel.proxy.options.length ** 2 + vessel.proxy.options.width ** 2) / 12
      const yawRate = vessel.body.angvel().y
      const torque = inertia * (desiredRate * 2.8 - yawRate * 2.1)
      vessel.body.addTorque({ x: 0, y: torque, z: 0 }, true)
    }

    return forwardSpeed
  }

  private applyWaveAttitude(vessel: MarineBody, delta: number): void {
    // Rigid bodies receive their attitude only through distributed buoyancy.
    // The visual path keeps the filtered presentation-only sea response.
    if (vessel.attitudeMode === 'rigidBody') return
    if (vessel.attitudeResponse <= 0 || (vessel.maxPitch <= 0 && vessel.maxRoll <= 0)) return

    const translation = vessel.body.translation()
    const rotation = vessel.body.rotation()
    this.tempQuaternion.set(rotation.x, rotation.y, rotation.z, rotation.w)
    const forward = new THREE.Vector3(1, 0, 0).applyQuaternion(this.tempQuaternion).normalize()
    const right = new THREE.Vector3(0, 0, 1).applyQuaternion(this.tempQuaternion).normalize()
    const center = new THREE.Vector3(translation.x, translation.y, translation.z)
    const halfLength = vessel.proxy.options.length * 0.5
    const halfWidth = vessel.proxy.options.width * 0.5
    const fore = center.clone().add(forward.clone().multiplyScalar(halfLength * 0.62))
    const aft = center.clone().add(forward.clone().multiplyScalar(-halfLength * 0.62))
    const starboard = center.clone().add(right.clone().multiplyScalar(halfWidth * 0.85))
    const port = center.clone().add(right.clone().multiplyScalar(-halfWidth * 0.85))
    const foreH = this.ocean.sampleSurfaceAt(fore.x, fore.z).height
    const aftH = this.ocean.sampleSurfaceAt(aft.x, aft.z).height
    const starboardH = this.ocean.sampleSurfaceAt(starboard.x, starboard.z).height
    const portH = this.ocean.sampleSurfaceAt(port.x, port.z).height
    const targetPitch = THREE.MathUtils.clamp(
      Math.atan2(foreH - aftH, halfLength * 1.24),
      -vessel.maxPitch,
      vessel.maxPitch,
    )
    const targetRoll = THREE.MathUtils.clamp(
      -Math.atan2(starboardH - portH, halfWidth * 1.7),
      -vessel.maxRoll,
      vessel.maxRoll,
    )
    const smoothing = 1 - Math.exp(-delta * vessel.attitudeResponse)
    vessel.smoothedPitch = THREE.MathUtils.lerp(vessel.smoothedPitch, targetPitch, smoothing)
    vessel.smoothedRoll = THREE.MathUtils.lerp(vessel.smoothedRoll, targetRoll, smoothing)
  }

  private limitRigidBodyAttitude(vessel: MarineBody): void {
    if (vessel.attitudeMode !== 'rigidBody') return
    const rotation = vessel.body.rotation()
    const current = new THREE.Quaternion(rotation.x, rotation.y, rotation.z, rotation.w).normalize()
    const euler = new THREE.Euler().setFromQuaternion(current, 'YXZ')
    const pitchLimit = vessel.maxPitch * 1.18
    const rollLimit = vessel.maxRoll * 1.18
    const limitedPitch = THREE.MathUtils.clamp(euler.z, -pitchLimit, pitchLimit)
    const limitedRoll = THREE.MathUtils.clamp(euler.x, -rollLimit, rollLimit)
    if (Math.abs(limitedPitch - euler.z) < 0.00001 && Math.abs(limitedRoll - euler.x) < 0.00001) return

    const limited = new THREE.Quaternion().setFromEuler(new THREE.Euler(limitedRoll, euler.y, limitedPitch, 'YXZ'))
    vessel.body.setRotation({ x: limited.x, y: limited.y, z: limited.z, w: limited.w }, true)
    const angularVelocity = vessel.body.angvel()
    vessel.body.setAngvel({ x: 0, y: angularVelocity.y, z: 0 }, true)
  }

  private limitWaterline(body: RAPIER.RigidBody, clearance: VesselWaterlineClearance): void {
    const position = body.translation()
    const rotation = body.rotation()
    this.tempQuaternion.set(rotation.x, rotation.y, rotation.z, rotation.w)
    const waterlineAt = (localPoint: THREE.Vector3): number => {
      const offset = this.tempVector.copy(localPoint).applyQuaternion(this.tempQuaternion)
      return this.ocean.sampleSurfaceAt(position.x + offset.x, position.z + offset.z).height - offset.y
    }

    let minY = -Infinity
    let maxY = Infinity
    for (const point of clearance.deck) minY = Math.max(minY, waterlineAt(point) + WATERLINE_MARGIN)
    for (const point of clearance.propeller) maxY = Math.min(maxY, waterlineAt(point) - WATERLINE_MARGIN)

    // For an exceptionally steep wave, split any conflicting clearance evenly.
    const y = minY <= maxY ? THREE.MathUtils.clamp(position.y, minY, maxY) : (minY + maxY) * 0.5
    if (y === position.y) return
    body.setTranslation({ x: position.x, y, z: position.z }, true)
    const velocity = body.linvel()
    if ((position.y - y) * velocity.y > 0) {
      body.setLinvel({ x: velocity.x, y: 0, z: velocity.z }, true)
    }
  }

  private syncObjects(): void {
    for (const vessel of this.bodies.values()) {
      this.syncRootFromBody(vessel)
      if (!vessel.onMotion) continue
      const velocity = vessel.body.linvel()
      const forward = this.tempVector.set(1, 0, 0).applyQuaternion(vessel.root.quaternion)
      const speed = velocity.x * forward.x + velocity.z * forward.z
      const targetDepth = resolveTargetDraft(vessel.targetDraft) - vessel.proxy.options.draft
      const depth = Math.max(0, vessel.smoothedWaterHeight * waveFollowing(targetDepth) - vessel.root.position.y)
      vessel.onMotion(speed, depth)
    }
  }

  private syncRootFromBody(vessel: MarineBody): void {
    const translation = vessel.body.translation()
    const rotation = vessel.body.rotation()
    this.tempQuaternion.set(rotation.x, rotation.y, rotation.z, rotation.w)
    vessel.root.position.set(translation.x, translation.y, translation.z)
    if (vessel.attitudeMode === 'rigidBody') {
      vessel.root.quaternion.copy(this.tempQuaternion)
      return
    }
    const forward = this.tempVector.set(1, 0, 0).applyQuaternion(this.tempQuaternion)
    const yaw = Math.atan2(-forward.z, forward.x)
    vessel.root.quaternion.setFromEuler(new THREE.Euler(vessel.smoothedRoll, yaw, vessel.smoothedPitch, 'YXZ'))
  }
}

function resolveTargetDraft(targetDraft: number | (() => number)): number {
  return typeof targetDraft === 'function' ? targetDraft() : targetDraft
}

function waveFollowing(depth: number): number {
  return 1 - THREE.MathUtils.smoothstep(depth, 1.5, 12)
}
