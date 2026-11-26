import * as THREE from 'three'
import type { SubmarineController } from '../uboat/SubmarineController'

export type AimingViewMode = 'none' | 'surfaceAim' | 'periscope'

// Offsets from the model's top center, in meters along the vessel's local axes.
export const SURFACE_AIM_FORWARD_OFFSET_METERS = 7 // Positive toward the bow.
export const SURFACE_AIM_STARBOARD_OFFSET_METERS = 0 // Positive toward starboard.
export const SURFACE_AIM_UP_OFFSET_METERS = 0 // Positive upward.

const PERISCOPE_CAMERA_Y = 0.4
const LOCAL_UP = new THREE.Vector3(0, 1, 0)
const LOOK_DISTANCE = 450
const MOUSE_SENSITIVITY = 0.004

type AimingTarget = Pick<SubmarineController,
  'root' | 'heading' | 'surfaceAimAnchor' | 'metersToScene' | 'isAtSurface' | 'isAtPeriscopeDepth'
>

interface AimingControls {
  enabled: boolean
  autoRotate: boolean
  target: THREE.Vector3
}

export class AimingViewController {
  public mode: AimingViewMode = 'none'
  public periscopeYaw = 0
  public isDragging = false

  private surfaceYawOffset = 0
  private readonly sightDirection = new THREE.Vector3()
  private lastPointerX = 0
  private readonly savedCameraPosition = new THREE.Vector3()
  private readonly savedControlsTarget = new THREE.Vector3()
  private hasSavedCamera = false
  private readonly cameraWorldOffset = new THREE.Vector3()
  private readonly hullOrientation = new THREE.Quaternion()

  get isActive(): boolean {
    return this.mode !== 'none'
  }

  toggle(submarine: AimingTarget, camera: THREE.PerspectiveCamera, controls: AimingControls): string | null {
    if (this.isActive) {
      this.disable(camera, controls)
      return null
    }

    if (submarine.isAtSurface()) {
      this.mode = 'surfaceAim'
    } else if (submarine.isAtPeriscopeDepth()) {
      this.mode = 'periscope'
    } else {
      return '请前往水面或潜望镜深度 13–15 m'
    }

    this.savedCameraPosition.copy(camera.position)
    this.savedControlsTarget.copy(controls.target)
    this.hasSavedCamera = true
    this.surfaceYawOffset = 0
    this.periscopeYaw = submarine.heading
    controls.enabled = false
    controls.autoRotate = false
    this.updateCamera(camera, submarine)
    return null
  }

  disable(camera: THREE.PerspectiveCamera, controls: Pick<AimingControls, 'enabled' | 'target'>): void {
    this.mode = 'none'
    this.isDragging = false
    if (this.hasSavedCamera) {
      camera.position.copy(this.savedCameraPosition)
      controls.target.copy(this.savedControlsTarget)
      camera.lookAt(controls.target)
      this.hasSavedCamera = false
    }
    controls.enabled = true
  }

  updateValidity(submarine: AimingTarget): string | null {
    if (this.mode === 'surfaceAim' && !submarine.isAtSurface()) return '请保持水面瞄准深度'
    if (this.mode === 'periscope' && !submarine.isAtPeriscopeDepth()) return '请前往潜望镜深度 13–15 m'
    return null
  }

  updateCamera(camera: THREE.PerspectiveCamera, submarine: AimingTarget): void {
    if (!this.isActive) return

    if (this.mode === 'surfaceAim') {
      submarine.surfaceAimAnchor.getWorldPosition(camera.position)
      submarine.surfaceAimAnchor.getWorldQuaternion(this.hullOrientation)
      this.cameraWorldOffset
        .set(
          SURFACE_AIM_FORWARD_OFFSET_METERS,
          SURFACE_AIM_UP_OFFSET_METERS,
          SURFACE_AIM_STARBOARD_OFFSET_METERS,
        )
        .multiplyScalar(submarine.metersToScene)
        .applyQuaternion(this.hullOrientation)
      camera.position.add(this.cameraWorldOffset)
      // The bow points along local +X and a Three.js camera looks along -Z.
      camera.quaternion.setFromAxisAngle(LOCAL_UP, this.surfaceYawOffset - Math.PI / 2)
        .premultiply(this.hullOrientation)
      camera.getWorldDirection(this.sightDirection)
      this.periscopeYaw = Math.atan2(-this.sightDirection.z, this.sightDirection.x)
      return
    } else {
      submarine.root.getWorldPosition(camera.position)
      camera.position.y = PERISCOPE_CAMERA_Y
    }

    const { x, y, z } = camera.position
    camera.lookAt(
      x + Math.cos(this.periscopeYaw) * LOOK_DISTANCE,
      y,
      z - Math.sin(this.periscopeYaw) * LOOK_DISTANCE,
    )
  }

  handlePointerDown(event: PointerEvent): void {
    this.isDragging = true
    this.lastPointerX = event.clientX
  }

  handlePointerMove(event: PointerEvent): void {
    if (!this.isDragging) return

    const deltaX = event.clientX - this.lastPointerX
    this.lastPointerX = event.clientX
    if (this.mode === 'surfaceAim') this.surfaceYawOffset -= deltaX * MOUSE_SENSITIVITY
    else this.periscopeYaw -= deltaX * MOUSE_SENSITIVITY
  }

  handlePointerUp(): void {
    this.isDragging = false
  }
}
