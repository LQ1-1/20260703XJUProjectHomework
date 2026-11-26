import * as THREE from 'three'

const PARTICLE_COUNT = 420

export class UnderwaterParticles {
  private readonly points: THREE.Points<THREE.BufferGeometry, THREE.ShaderMaterial>

  constructor(scene: THREE.Scene, metersPerUnit: number) {
    const geometry = new THREE.BufferGeometry()
    const seeds = new Float32Array(PARTICLE_COUNT * 3)
    for (let i = 0; i < seeds.length; i += 1) seeds[i] = Math.random()
    geometry.setAttribute('position', new THREE.BufferAttribute(seeds, 3))
    const material = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      uniforms: {
        uTime: { value: 0 },
        uVisibility: { value: 0 },
        uMetersPerUnit: { value: metersPerUnit },
      },
      vertexShader: `
        uniform float uTime;
        uniform float uMetersPerUnit;
        varying float vOpacity;

        void main() {
          // Anchor the field to world space and wrap it smoothly around the eye.
          vec3 span = vec3(76.0, 52.0, 76.0);
          vec3 eye = cameraPosition * uMetersPerUnit;
          vec3 motion = vec3(0.24, 0.10 + 0.08 * position.x, -0.16) * uTime;
          vec3 offset = mod(position * span + motion - eye + span * 0.5, span) - span * 0.5;
          vec3 world = cameraPosition + offset / uMetersPerUnit;
          float distanceMeters = length(offset);
          vOpacity = smoothstep(1.2, 4.0, distanceMeters)
            * (1.0 - smoothstep(14.0, 26.0, distanceMeters))
            * smoothstep(0.4, 2.2, -world.y * uMetersPerUnit);
          gl_Position = projectionMatrix * viewMatrix * vec4(world, 1.0);
          gl_PointSize = clamp((10.0 + position.z * 10.0) / max(distanceMeters, 1.0), 1.0, 3.0);
        }
      `,
      fragmentShader: `
        uniform float uVisibility;
        varying float vOpacity;

        void main() {
          float shape = 1.0 - smoothstep(0.08, 0.5, length(gl_PointCoord - 0.5));
          gl_FragColor = vec4(0.36, 0.64, 0.62, vOpacity * shape * uVisibility * 0.38);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }
      `,
    })
    this.points = new THREE.Points(geometry, material)
    this.points.name = 'UnderwaterParticles'
    this.points.frustumCulled = false
    this.points.visible = false
    scene.add(this.points)
  }

  update(camera: THREE.Vector3, delta: number, visibility: number, light: number): void {
    this.points.visible = visibility > 0.01 && camera.y < 0
    this.points.material.uniforms.uVisibility!.value = visibility * light
    this.points.material.uniforms.uTime!.value += delta
  }

  dispose(): void {
    this.points.removeFromParent()
    this.points.geometry.dispose()
    this.points.material.dispose()
  }
}
