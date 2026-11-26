import * as THREE from 'three'

export interface OceanSurfaceSample {
  height: number
  normal: THREE.Vector3
  displacement: THREE.Vector2
}

export interface OceanWindState {
  direction: THREE.Vector2
  speed: number
  directionDegrees: number
  transitionProgress: number
}

export interface OceanSimulation {
  readonly size: number
  readonly resolution: number
  readonly mode: 'gpu' | 'cpu'

  update(delta: number): boolean
  sampleSurfaceAt(x: number, z: number): OceanSurfaceSample
  setWind?(direction: THREE.Vector2, speed: number, transitionSeconds?: number): void
  getWindState?(): OceanWindState
  dispose(): void
}

export interface OceanSimulationOptions {
  /** Visible ocean mesh patch size in scene units. */
  size: number
  /** Period of the repeated FFT wave tile in scene units. */
  wavePatchSize?: number
  resolution: number
  windSpeed: number
  windDirection: THREE.Vector2
  heightScale: number
  choppiness: number
  sampleHz: number
  renderer?: THREE.WebGLRenderer
  sunDirection?: THREE.Vector3
}
