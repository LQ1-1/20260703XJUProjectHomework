import * as THREE from 'three'
import type { Updatable } from '../engine/GameEngine'
import type { VesselWaterContact } from './MarinePhysicsController'
import type { OceanController } from '../ocean/OceanController'
import { createVesselWakeMaterial, VesselWakeTrail } from './VesselWakeTrail'

export interface VesselWakeFoamSystemOptions {
  scene: THREE.Scene
  ocean: Pick<OceanController, 'getWindState' | 'sampleSurfaceAt'>
  maxParticles?: number
}

export interface VesselWakeEmitterOptions extends VesselWaterContact {
  root: THREE.Object3D
  length: number
  width: number
}

interface FoamParticle {
  life: number
  maxLife: number
  velocity: THREE.Vector2
}

/**
 * Surface-bound wake and bow foam. Unlike splash droplets, these particles
 * remain on the sampled FFT surface for their whole lifetime.
 */
export class VesselWakeFoamSystem implements Updatable {
  public readonly points: THREE.Points<THREE.BufferGeometry, THREE.ShaderMaterial>

  private readonly particles: FoamParticle[]
  private readonly positions: Float32Array
  private readonly alphas: Float32Array
  private readonly sizes: Float32Array
  private readonly root = new THREE.Group()
  private readonly trailMaterial = createVesselWakeMaterial()
  private readonly underwaterTrailMaterial = createVesselWakeMaterial(true)
  private readonly trails = new Map<THREE.Object3D, VesselWakeTrail>()
  private elapsed = 0
  private readonly emissionCarry = new WeakMap<THREE.Object3D, number>()
  private readonly tempPosition = new THREE.Vector3()
  private readonly tempQuaternion = new THREE.Quaternion()
  private readonly forward = new THREE.Vector3()
  private readonly right = new THREE.Vector3()
  private cursor = 0
  private disposed = false

  constructor(private readonly options: VesselWakeFoamSystemOptions) {
    const maxParticles = options.maxParticles ?? 2400
    this.positions = new Float32Array(maxParticles * 3)
    this.alphas = new Float32Array(maxParticles)
    this.sizes = new Float32Array(maxParticles)
    this.particles = Array.from({ length: maxParticles }, () => ({
      life: 0,
      maxLife: 1,
      velocity: new THREE.Vector2(),
    }))

    for (let i = 0; i < maxParticles; i += 1) this.positions[i * 3 + 1] = -10000

    const geometry = new THREE.BufferGeometry()
    geometry.setAttribute('position', new THREE.BufferAttribute(this.positions, 3))
    geometry.setAttribute('alpha', new THREE.BufferAttribute(this.alphas, 1))
    geometry.setAttribute('size', new THREE.BufferAttribute(this.sizes, 1))
    const material = new THREE.ShaderMaterial({
      transparent: true,
      fog: true,
      depthWrite: false,
      uniforms: { ...THREE.UniformsUtils.clone(THREE.UniformsLib.fog), uColor: { value: new THREE.Color(0xe2f7fa) } },
      vertexShader: `
        attribute float alpha;
        attribute float size;
        varying float vAlpha;
        #include <fog_pars_vertex>
        void main() {
          vAlpha = alpha;
          vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
          gl_PointSize = size * (300.0 / max(-mvPosition.z, 1.0));
          gl_Position = projectionMatrix * mvPosition;
          #include <fog_vertex>
        }
      `,
      fragmentShader: `
        varying float vAlpha;
        uniform vec3 uColor;
        #include <fog_pars_fragment>
        void main() {
          vec2 p = gl_PointCoord - vec2(0.5);
          float soft = 1.0 - smoothstep(0.18, 0.5, length(p));
          float cells = 0.68 + 0.32 * sin(24.0 * p.x + sin(17.0 * p.y)) * cos(18.0 * p.y);
          gl_FragColor = vec4(uColor, vAlpha * soft * cells * 0.76);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
          #include <fog_fragment>
        }
      `,
    })
    this.points = new THREE.Points(geometry, material)
    this.points.name = 'VesselWakeFoamParticles'
    this.points.frustumCulled = false
    this.root.name = 'VesselWakeFoamSystem'
    this.root.add(this.points)
    options.scene.add(this.root)
  }

  emitFromVessel(options: VesselWakeEmitterOptions): void {
    const speed = Math.abs(options.speed)
    if (this.disposed || speed < 0.45 || options.strength <= 0) return

    options.root.updateMatrixWorld()
    options.root.getWorldPosition(this.tempPosition)
    options.root.getWorldQuaternion(this.tempQuaternion)
    this.forward.set(Math.sign(options.speed), 0, 0).applyQuaternion(this.tempQuaternion)
    this.forward.setY(0).normalize()
    this.right.set(-this.forward.z, 0, this.forward.x)

    const contact = THREE.MathUtils.clamp(options.strength / Math.max(options.length * options.width * 0.32, 1), 0, 1)
    let trail = this.trails.get(options.root)
    if (!trail) {
      trail = new VesselWakeTrail(this.trailMaterial, this.underwaterTrailMaterial)
      this.trails.set(options.root, trail)
      this.root.add(trail.mesh)
    }
    const sternOffset = options.length * 0.49
    trail.record(
      this.tempPosition.x - this.forward.x * sternOffset,
      this.tempPosition.z - this.forward.z * sternOffset,
      this.right, options.width, options.speed, contact, this.elapsed,
    )
    const emissionRate = (3 + speed * 2.1) * contact
    const pending = (this.emissionCarry.get(options.root) ?? 0) + emissionRate * options.delta
    const count = Math.floor(pending)
    this.emissionCarry.set(options.root, pending - count)

    for (let i = 0; i < count; i += 1) {
      const isBowFoam = Math.random() < 0.38
      const side = Math.random() < 0.5 ? -1 : 1
      const longitudinal = (isBowFoam ? 0.43 : -0.49) * options.length
        + THREE.MathUtils.randFloatSpread(options.width * 0.6)
      const lateral = isBowFoam
        ? side * THREE.MathUtils.randFloat(0.24, 0.47) * options.width
        : THREE.MathUtils.randFloatSpread(options.width * 0.56)
      const x = this.tempPosition.x + this.forward.x * longitudinal + this.right.x * lateral
      const z = this.tempPosition.z + this.forward.z * longitudinal + this.right.z * lateral
      // The bow wave forms diverging arms. Stern foam stays closer to the propeller stream.
      const slip = speed * (isBowFoam ? 0.13 : 0.07)
      const spread = side * speed * (isBowFoam ? 0.34 : 0.10)
      const vx = this.right.x * spread - this.forward.x * slip
      const vz = this.right.z * spread - this.forward.z * slip
      this.spawn(x, z, vx, vz, options.width, isBowFoam, contact)
    }
  }

  update(deltaSeconds: number): void {
    if (this.disposed) return
    this.elapsed += deltaSeconds
    const wind = this.options.ocean.getWindState()
    const windX = wind.direction.x * wind.speed * 0.018
    const windZ = wind.direction.y * wind.speed * 0.018
    for (const [vessel, trail] of this.trails) {
      if (!trail.update(this.options.ocean, this.elapsed, windX, windZ)) {
        trail.dispose()
        this.trails.delete(vessel)
      }
    }
    const positionAttribute = this.points.geometry.getAttribute('position')
    const alphaAttribute = this.points.geometry.getAttribute('alpha')
    const sizeAttribute = this.points.geometry.getAttribute('size')
    if (!(positionAttribute instanceof THREE.BufferAttribute) || !(alphaAttribute instanceof THREE.BufferAttribute) || !(sizeAttribute instanceof THREE.BufferAttribute)) return

    for (let i = 0; i < this.particles.length; i += 1) {
      const particle = this.particles[i]!
      if (particle.life <= 0) continue
      particle.life = Math.max(0, particle.life - deltaSeconds)
      particle.velocity.x = THREE.MathUtils.lerp(particle.velocity.x, windX, deltaSeconds * 0.28)
      particle.velocity.y = THREE.MathUtils.lerp(particle.velocity.y, windZ, deltaSeconds * 0.28)
      const x = (this.positions[i * 3] ?? 0) + particle.velocity.x * deltaSeconds
      const z = (this.positions[i * 3 + 2] ?? 0) + particle.velocity.y * deltaSeconds
      const water = this.options.ocean.sampleSurfaceAt(x, z)
      this.positions[i * 3] = x
      this.positions[i * 3 + 1] = water.height + 0.075
      this.positions[i * 3 + 2] = z
      const fade = THREE.MathUtils.clamp(particle.life / particle.maxLife, 0, 1)
      this.alphas[i] = fade * fade
      this.sizes[i] = (this.sizes[i] ?? 0) * (1 + deltaSeconds * 0.14)
      if (particle.life <= 0) {
        this.positions[i * 3 + 1] = -10000
        this.alphas[i] = 0
      }
    }
    positionAttribute.needsUpdate = true
    alphaAttribute.needsUpdate = true
    sizeAttribute.needsUpdate = true
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.root.removeFromParent()
    for (const trail of this.trails.values()) trail.dispose()
    this.trails.clear()
    this.trailMaterial.dispose()
    this.underwaterTrailMaterial.dispose()
    this.points.geometry.dispose()
    this.points.material.dispose()
  }

  private spawn(x: number, z: number, velocityX: number, velocityZ: number, width: number, isBowFoam: boolean, contact: number): void {
    const index = this.cursor
    this.cursor = (this.cursor + 1) % this.particles.length
    const particle = this.particles[index]!
    particle.maxLife = THREE.MathUtils.lerp(3, isBowFoam ? 6 : 9, contact) * THREE.MathUtils.lerp(0.8, 1.2, Math.random())
    particle.life = particle.maxLife
    particle.velocity.set(velocityX, velocityZ)
    const water = this.options.ocean.sampleSurfaceAt(x, z)
    this.positions[index * 3] = x
    this.positions[index * 3 + 1] = water.height + 0.075
    this.positions[index * 3 + 2] = z
    this.alphas[index] = 1
    this.sizes[index] = THREE.MathUtils.lerp(isBowFoam ? 1.1 : 0.75, isBowFoam ? 2.6 : 1.9, Math.random()) * Math.max(0.6, width / 7)
  }
}
