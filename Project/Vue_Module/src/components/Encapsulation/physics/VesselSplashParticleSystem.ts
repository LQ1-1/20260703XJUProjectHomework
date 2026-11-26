import * as THREE from 'three'
import type { Updatable } from '../engine/GameEngine'
import type { VesselWaterContact } from './MarinePhysicsController'
import type { OceanController } from '../ocean/OceanController'

export interface VesselSplashParticleSystemOptions {
  scene: THREE.Scene
  ocean: OceanController
  maxParticles?: number
}

export interface VesselSplashEmitterOptions extends VesselWaterContact {
  root: THREE.Object3D
  length: number
  width: number
}

interface Particle {
  life: number
  maxLife: number
  velocity: THREE.Vector3
}

const GRAVITY = 9.81
const AIR_DRAG = 0.62
const WIND_DRAG = 0.44

export class VesselSplashParticleSystem implements Updatable {
  public readonly points: THREE.Points<THREE.BufferGeometry, THREE.ShaderMaterial>

  private readonly particles: Particle[]
  private readonly positions: Float32Array
  private readonly alphas: Float32Array
  private readonly root = new THREE.Group()
  private cursor = 0
  private disposed = false

  private readonly emissionCarry = new WeakMap<THREE.Object3D, number>()
  private readonly tempPosition = new THREE.Vector3()
  private readonly tempQuaternion = new THREE.Quaternion()
  private readonly forward = new THREE.Vector3()
  private readonly right = new THREE.Vector3()

  constructor(private readonly options: VesselSplashParticleSystemOptions) {
    const maxParticles = options.maxParticles ?? 1800
    this.positions = new Float32Array(maxParticles * 3)
    this.alphas = new Float32Array(maxParticles)
    this.particles = Array.from({ length: maxParticles }, () => ({
      life: 0,
      maxLife: 1,
      velocity: new THREE.Vector3(),
    }))

    for (let i = 0; i < maxParticles; i += 1) {
      this.positions[i * 3] = 0
      this.positions[i * 3 + 1] = -10000
      this.positions[i * 3 + 2] = 0
      this.alphas[i] = 0
    }

    const geometry = new THREE.BufferGeometry()
    geometry.setAttribute('position', new THREE.BufferAttribute(this.positions, 3))
    geometry.setAttribute('alpha', new THREE.BufferAttribute(this.alphas, 1))

    const material = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      uniforms: {
        uColor: { value: new THREE.Color(0xe8fbff) },
        uSize: { value: 0.72 },
      },
      vertexShader: `
        attribute float alpha;
        varying float vAlpha;
        uniform float uSize;

        void main() {
          vAlpha = alpha;
          vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
          gl_PointSize = uSize * (300.0 / max(-mvPosition.z, 1.0));
          gl_Position = projectionMatrix * mvPosition;
        }
      `,
      fragmentShader: `
        varying float vAlpha;
        uniform vec3 uColor;

        void main() {
          vec2 p = gl_PointCoord - vec2(0.5);
          float soft = 1.0 - smoothstep(0.22, 0.5, length(p));
          gl_FragColor = vec4(uColor, vAlpha * soft * 0.82);
        }
      `,
    })

    this.points = new THREE.Points(geometry, material)
    this.points.name = 'VesselSplashParticles'
    this.points.frustumCulled = false
    this.root.name = 'VesselSplashParticleSystem'
    this.root.add(this.points)
    options.scene.add(this.root)
  }

  emitFromVessel(options: VesselSplashEmitterOptions): void {
    if (this.disposed || options.strength <= 0) return

    options.root.updateMatrixWorld()
    options.root.getWorldPosition(this.tempPosition)
    options.root.getWorldQuaternion(this.tempQuaternion)
    this.forward.set(1, 0, 0).applyQuaternion(this.tempQuaternion).normalize()
    this.right.set(0, 0, 1).applyQuaternion(this.tempQuaternion).normalize()

    const wetArea = Math.max(options.length * options.width, 1)
    const contact = THREE.MathUtils.clamp(options.strength / (wetArea * 0.32), 0, 1)
    const speed = Math.abs(options.speed)
    const rate = contact * (Math.max(speed - 1.2, 0) * 4.5 + Math.min(options.impactSpeed, 4) * 25)
    const pending = (this.emissionCarry.get(options.root) ?? 0) + rate * options.delta
    const spawnCount = Math.floor(pending)
    this.emissionCarry.set(options.root, pending - spawnCount)
    if (spawnCount <= 0) return

    for (let i = 0; i < spawnCount; i += 1) {
      const end = Math.sign(options.speed) || 1
      const longitudinal = end * THREE.MathUtils.lerp(0.12, 0.49, Math.random()) * options.length
      const sideSign = Math.random() < 0.5 ? -1 : 1
      const lateral = sideSign * THREE.MathUtils.lerp(0.38, 0.58, Math.random()) * options.width
      const x = this.tempPosition.x + this.forward.x * longitudinal + this.right.x * lateral
      const z = this.tempPosition.z + this.forward.z * longitudinal + this.right.z * lateral
      const water = this.options.ocean.sampleSurfaceAt(x, z)
      const outward = this.right.clone().multiplyScalar(sideSign)
      const along = this.forward.clone().multiplyScalar(THREE.MathUtils.lerp(0.2, 1.2, Math.random()))
      const upSpeed = THREE.MathUtils.lerp(1.5, 5.8, contact) * THREE.MathUtils.lerp(0.72, 1.24, Math.random())
      const sideSpeed = THREE.MathUtils.lerp(1.2, 4.8, contact) * THREE.MathUtils.lerp(0.7, 1.3, Math.random())
      const forwardSpeed = end * speed * 0.22 * THREE.MathUtils.lerp(0.5, 1.15, Math.random())
      const velocity = outward.multiplyScalar(sideSpeed).add(along.multiplyScalar(forwardSpeed))
      velocity.y = upSpeed + options.impactSpeed * 0.55 + Math.max(0, 1 - water.normal.y) * 1.8
      this.spawn(x, water.height + THREE.MathUtils.lerp(0.04, 0.42, Math.random()), z, velocity, contact)
    }
  }

  update(deltaSeconds: number): void {
    if (this.disposed) return
    const wind = this.options.ocean.getWindState()
    const windVelocity = new THREE.Vector3(wind.direction.x, 0, wind.direction.y).multiplyScalar(wind.speed)
    const positionAttribute = this.points.geometry.attributes.position
    const alphaAttribute = this.points.geometry.attributes.alpha
    if (!(positionAttribute instanceof THREE.BufferAttribute) || !(alphaAttribute instanceof THREE.BufferAttribute)) {
      return
    }

    for (let i = 0; i < this.particles.length; i += 1) {
      const particle = this.particles[i]!
      if (particle.life <= 0) continue

      particle.life = Math.max(0, particle.life - deltaSeconds)
      const px = this.positions[i * 3] ?? 0
      const py = this.positions[i * 3 + 1] ?? -10000
      const pz = this.positions[i * 3 + 2] ?? 0
      particle.velocity.y -= GRAVITY * deltaSeconds
      particle.velocity.lerp(windVelocity, WIND_DRAG * deltaSeconds)
      particle.velocity.multiplyScalar(Math.max(0, 1 - AIR_DRAG * deltaSeconds))

      const nextX = px + particle.velocity.x * deltaSeconds
      const nextZ = pz + particle.velocity.z * deltaSeconds
      const waterHeight = this.options.ocean.sampleSurfaceAt(nextX, nextZ).height
      const nextY = Math.max(waterHeight + 0.02, py + particle.velocity.y * deltaSeconds)
      this.positions[i * 3] = nextX
      this.positions[i * 3 + 1] = nextY
      this.positions[i * 3 + 2] = nextZ

      if (nextY <= waterHeight + 0.04 && particle.velocity.y < 0) {
        particle.velocity.y *= -0.08
        particle.velocity.x *= 0.55
        particle.velocity.z *= 0.55
        particle.life = Math.min(particle.life, 0.42)
      }

      const fade = THREE.MathUtils.clamp(particle.life / particle.maxLife, 0, 1)
      this.alphas[i] = fade * fade
      if (particle.life <= 0) {
        this.positions[i * 3 + 1] = -10000
        this.alphas[i] = 0
      }
    }

    positionAttribute.needsUpdate = true
    alphaAttribute.needsUpdate = true
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.root.removeFromParent()
    this.points.geometry.dispose()
    this.points.material.dispose()
  }

  private spawn(x: number, y: number, z: number, velocity: THREE.Vector3, contact: number): void {
    const index = this.cursor
    this.cursor = (this.cursor + 1) % this.particles.length
    const particle = this.particles[index]!
    particle.maxLife = THREE.MathUtils.lerp(0.65, 1.55, contact) * THREE.MathUtils.lerp(0.75, 1.25, Math.random())
    particle.life = particle.maxLife
    particle.velocity.copy(velocity)
    this.positions[index * 3] = x
    this.positions[index * 3 + 1] = y
    this.positions[index * 3 + 2] = z
    this.alphas[index] = 1
  }
}
