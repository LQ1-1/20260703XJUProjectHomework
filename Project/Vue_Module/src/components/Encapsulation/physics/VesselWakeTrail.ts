import * as THREE from 'three'
import { UNDERWATER_WAKE_LAYER } from '../constant/sceneUnits'
import type { OceanController } from '../ocean/OceanController'

const LIFETIME_SECONDS = 24
const SAMPLE_SPACING = 2.2
const MAX_SECTIONS = 128
const TRANSVERSE_SEGMENTS = 8
const ROW_SIZE = TRANSVERSE_SEGMENTS + 1
const SURFACE_LIFT = 0.16

interface WakeSection {
  x: number
  z: number
  rightX: number
  rightZ: number
  halfWidth: number
  spread: number
  strength: number
  time: number
  distance: number
  connected: boolean
}

/** Builds a connected, surface-conforming foam trail from previous stern positions. */
export class VesselWakeTrail {
  readonly mesh: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>
  private readonly sections: WakeSection[] = []
  private readonly positions = new THREE.Float32BufferAttribute(MAX_SECTIONS * ROW_SIZE * 3, 3)
  private readonly coordinates = new THREE.Float32BufferAttribute(MAX_SECTIONS * ROW_SIZE * 2, 2)
  private readonly opacity = new THREE.Float32BufferAttribute(MAX_SECTIONS * ROW_SIZE, 1)
  private readonly indices = new THREE.Uint16BufferAttribute((MAX_SECTIONS - 1) * TRANSVERSE_SEGMENTS * 6, 1)
  private lastContact = -Infinity
  private lastHeadingSign = 0

  constructor(material: THREE.ShaderMaterial, underwaterMaterial: THREE.ShaderMaterial) {
    const geometry = new THREE.BufferGeometry()
    geometry.setAttribute('position', this.positions.setUsage(THREE.DynamicDrawUsage))
    geometry.setAttribute('uv', this.coordinates.setUsage(THREE.DynamicDrawUsage))
    geometry.setAttribute('opacity', this.opacity.setUsage(THREE.DynamicDrawUsage))
    geometry.setIndex(this.indices.setUsage(THREE.DynamicDrawUsage))
    geometry.setDrawRange(0, 0)
    this.mesh = new THREE.Mesh(geometry, material)
    this.mesh.name = 'VesselSurfaceWake'
    this.mesh.frustumCulled = false

    // Both sides use the same animated trail. Only the submerged main camera sees the underside.
    const underside = new THREE.Mesh(geometry, underwaterMaterial)
    underside.name = 'VesselWakeUnderside'
    underside.layers.set(UNDERWATER_WAKE_LAYER)
    underside.frustumCulled = false
    this.mesh.add(underside)
  }

  record(
    x: number,
    z: number,
    right: THREE.Vector3,
    width: number,
    signedSpeed: number,
    contact: number,
    time: number,
  ): void {
    const last = this.sections.at(-1)
    const speed = Math.abs(signedSpeed)
    const headingSign = Math.sign(signedSpeed)
    const continuing = time - this.lastContact < 0.65 && this.lastHeadingSign === headingSign
    this.lastContact = time
    this.lastHeadingSign = headingSign
    const distance = last ? Math.hypot(x - last.x, z - last.z) : 0
    const connected = !!last && continuing && distance < Math.max(9, width)
    if (connected && distance < SAMPLE_SPACING) return

    this.sections.push({
      x, z,
      rightX: right.x, rightZ: right.z,
      halfWidth: Math.max(1, width * 0.48),
      spread: speed * 0.13,
      strength: THREE.MathUtils.smoothstep(speed, 0.4, 3) * THREE.MathUtils.lerp(0.5, 1, contact),
      time,
      distance: connected ? last.distance + distance : 0,
      connected,
    })
    if (this.sections.length > MAX_SECTIONS) this.sections.shift()
  }

  update(ocean: Pick<OceanController, 'sampleSurfaceAt'>, time: number, driftX: number, driftZ: number): boolean {
    while (this.sections.length && time - this.sections[0]!.time >= LIFETIME_SECONDS) this.sections.shift()
    const geometry = this.mesh.geometry
    if (this.sections.length < 2) {
      geometry.setDrawRange(0, 0)
      return this.sections.length > 0
    }

    let indexCount = 0
    for (const [row, section] of this.sections.entries()) {
      const age = time - section.time
      const fade = 1 - THREE.MathUtils.smoothstep(age, 2, LIFETIME_SECONDS)
      const halfWidth = section.halfWidth + age * section.spread
      const centerX = section.x + driftX * age
      const centerZ = section.z + driftZ * age
      for (let column = 0; column < ROW_SIZE; column += 1) {
        const across = (column / TRANSVERSE_SEGMENTS) * 2 - 1
        const x = centerX + section.rightX * halfWidth * across
        const z = centerZ + section.rightZ * halfWidth * across
        const vertex = row * ROW_SIZE + column
        const y = ocean.sampleSurfaceAt(x, z).height + SURFACE_LIFT
        this.positions.setXYZ(vertex, x, y, z)
        this.coordinates.setXY(vertex, across, section.distance)
        this.opacity.setX(vertex, section.strength * fade)

        if (row === 0 || column === TRANSVERSE_SEGMENTS || !section.connected) continue
        const previous = vertex - ROW_SIZE
        this.indices.setX(indexCount++, previous)
        this.indices.setX(indexCount++, previous + 1)
        this.indices.setX(indexCount++, vertex)
        this.indices.setX(indexCount++, previous + 1)
        this.indices.setX(indexCount++, vertex + 1)
        this.indices.setX(indexCount++, vertex)
      }
    }
    this.positions.needsUpdate = true
    this.coordinates.needsUpdate = true
    this.opacity.needsUpdate = true
    this.indices.needsUpdate = true
    geometry.setDrawRange(0, indexCount)
    return true
  }

  dispose(): void {
    this.mesh.removeFromParent()
    this.mesh.geometry.dispose()
  }
}

export function createVesselWakeMaterial(underside = false): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    transparent: true,
    side: underside ? THREE.BackSide : THREE.FrontSide,
    defines: underside ? { WAKE_UNDERSIDE: 1 } : {},
    depthWrite: false,
    fog: true,
    clipping: true,
    uniforms: {
      ...THREE.UniformsUtils.clone(THREE.UniformsLib.fog),
      uFoamColor: { value: new THREE.Color(underside ? 0xbbe8df : 0xe2f7f2) },
      uSurfaceLift: { value: SURFACE_LIFT },
    },
    vertexShader: `
      attribute float opacity;
      uniform float uSurfaceLift;
      varying vec2 vWakeCoord;
      varying float vOpacity;
      #include <fog_pars_vertex>
      #include <clipping_planes_pars_vertex>
      void main() {
        vWakeCoord = uv;
        vOpacity = opacity;
        vec4 world = modelMatrix * vec4(position, 1.0);
        #ifdef WAKE_UNDERSIDE
          float surfaceY = world.y - uSurfaceLift;
          // Recess the foam beneath the displaced sea mesh without moving it behind a near-waterline viewer.
          world.y = surfaceY - clamp((surfaceY - cameraPosition.y) * 0.38, 0.0, 0.36);
        #endif
        vec4 mvPosition = viewMatrix * world;
        gl_Position = projectionMatrix * mvPosition;
        #include <fog_vertex>
        #include <clipping_planes_vertex>
      }
    `,
    fragmentShader: `
      varying vec2 vWakeCoord;
      varying float vOpacity;
      uniform vec3 uFoamColor;
      #include <fog_pars_fragment>
      #include <clipping_planes_pars_fragment>

      float noise(vec2 p) {
        vec2 i = floor(p);
        vec2 f = fract(p);
        f = f * f * (3.0 - 2.0 * f);
        vec4 h = fract(sin(vec4(dot(i, vec2(127.1, 311.7))) +
          vec4(0.0, 127.1, 311.7, 438.8)) * 43758.5453);
        return mix(mix(h.x, h.y, f.x), mix(h.z, h.w, f.x), f.y);
      }

      void main() {
        #include <clipping_planes_fragment>
        float across = vWakeCoord.x;
        float along = vWakeCoord.y;
        float breakup = noise(vec2(across * 16.0, along * 0.44));
        float detail = noise(vec2(across * 43.0, along * 1.7));
        float shifted = abs(across + (breakup - 0.5) * 0.19);
        float wash = 1.0 - smoothstep(0.10, 0.55, shifted);
        float arms = 1.0 - smoothstep(0.025, 0.16, abs(shifted - 0.69));
        float edge = 1.0 - smoothstep(0.84, 1.0, abs(across));
        float foam = max(wash * 0.90, arms * 0.65) * edge;
        float textureAlpha = 0.46 + 0.40 * breakup + 0.14 * detail;
        gl_FragColor = vec4(uFoamColor, foam * textureAlpha * vOpacity);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
        #if defined(WAKE_UNDERSIDE) && defined(USE_FOG) && defined(FOG_EXP2)
          // Surface foam scatters light and remains distinguishable through the water at a shallow angle.
          float fogPath = fogDensity * vFogDepth * 0.66;
          gl_FragColor.rgb = mix(gl_FragColor.rgb, fogColor, 1.0 - exp(-fogPath * fogPath));
        #else
          #include <fog_fragment>
        #endif
      }
    `,
  })
}
