/**
 * CargoShipController — 货船控制器
 *
 * 货船在水面航行，沿固定航向匀速行驶，不潜水。
 * 高度由外部每帧注入（通过 OceanController 采样）。
 *
 * 使用方式（静态异步工厂）：
 *   const ship = await CargoShipController.create(engine, {
 *     coordinateCode: 'BE21',
 *     headingDegrees: 45,
 *     speedKnots: 10,
 *     modelUrl: libertyShipUrl,
 *   })
 *   engine.addUpdatable(ship)
 *   // 每帧 ship.updateHeight(ocean.sampledWaterHeight)
 */
import * as THREE from 'three'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import type { Updatable } from '../engine/GameEngine'
import type { GameEngine } from '../engine/GameEngine'
import type { CollisionEntitySnapshot, CollisionEvent } from '../modules/hitdetect'
import { CollisionDecision, CollisionSituationType } from '../modules/hitdetect.ts'
import {
  normalizeObjectToRealDimensions,
  disposeObject,
  type ModelRealDimensions,
} from '../modules/modelUtils'
import { findPropellerMeshes, updatePropellerRotation } from '../modules/propellerAnimation'
import { MapCode } from '../../../common/map/mapcode'
import {
  CARGO_MODEL_LENGTH_SCENE,
  LIBERTY_SHIP_REAL_DRAFT_METERS,
  LIBERTY_SHIP_REAL_LENGTH_METERS,
  LIBERTY_SHIP_MAX_PITCH_DEGREES,
  LIBERTY_SHIP_MAX_ROLL_DEGREES,
  METERS_TO_SCENE,
  SINK_DEPTH,
} from '../constant/sceneUnits'
import { GameEntityRegistry } from '../entitymanager/GameEntityRegistry.ts'
import type { OceanSurfaceSample } from '../ocean/OceanSimulation.ts'

// Waterline probes from the normalized Liberty hull and the highest propeller blade.
export const LIBERTY_SHIP_WATERLINE_CLEARANCE = {
  deck: ([
    [-62, 4.35, 4.5],
    [-42, 3.85, 7],
    [-22, 3.6, 7.5],
    [0, 3.7, 7.5],
    [22, 4.15, 7.1],
    [43, 5.45, 6.3],
    [59, 6.2, 4.2],
  ] as const).flatMap(([x, y, z]) => [new THREE.Vector3(x, y, z), new THREE.Vector3(x, y, -z)]),
  propeller: [new THREE.Vector3(-62.2, -2.17, -0.3)],
}

export interface CargoShipOptions {
  /** 唯一标识（用于碰撞、战役状态同步等） */
  id: string
  /** 地图坐标代码，如 "BE21" */
  coordinateCode?: string
  /** 地图坐标（数字）  */
  worldPosition?: {
    x: number
    z: number
  }
  /** 初始航向（罗盘度数，0=北，90=东） */
  headingDegrees: number
  /** 航速（节） */
  speedKnots: number
  /** GLB 模型文件路径 */
  modelUrl: string

  /** 模型管理对象 */
  entityRegistry: GameEntityRegistry
  metersToScene?: number
  realDimensions?: ModelRealDimensions
}

export class CargoShipController implements Updatable {
  public readonly id: string
  public readonly root: THREE.Group
  public readonly visual: THREE.Object3D
  private propellers: THREE.Object3D[] = []

  /** 模型归一化后的实际高度（场景单位），可用于距离测算 */
  public readonly modelHeight: number
  /** 模型归一化后的实际长度（场景单位） */
  public readonly modelLength: number

  /** 保存模型管理对象 */
  private readonly entityRegistry: GameEntityRegistry

  public heading = 0
  public currentSpeed = 0

  public isDestroyed = false  //商船是否被击沉
  public isSink = false //商船是否下沉到底，沉底后碰撞检测失效
  private isPhysicsControlled = false

  private movementDelta = new THREE.Vector3()
  private readonly sinkPitch = THREE.MathUtils.degToRad(-45)
  private wavePitch = 0
  private waveRoll = 0

  // ==================== 静态异步工厂 ====================

  /**
   * 创建完整初始化的货船控制器。
   * 自动加载模型、转换坐标代码、归一化并添加到场景。
   */
  static async create(
    engine: GameEngine,
    options: CargoShipOptions,
  ): Promise<CargoShipController> {
    // 1. 坐标代码 → 世界坐标

    // const mapCode = new MapCode(0, 0)
    // const worldPos = mapCode.getWorldLocation(options.coordinateCode)
    // const initialPosition = new THREE.Vector3(worldPos.first, 0, worldPos.second)

    //2026-07-09 兼容传入世界坐标的初始化方式
    let initialPosition: THREE.Vector3
    if (options.worldPosition) {
      initialPosition = new THREE.Vector3(options.worldPosition.x, 0, options.worldPosition.z)
    } else if (options.coordinateCode) {
      const mapCode = new MapCode(0, 0)
      const worldPos = mapCode.getWorldLocation(options.coordinateCode)
      initialPosition = new THREE.Vector3(worldPos.first, 0, worldPos.second)
    } else {
      throw new Error('SubmarineOptions requires either coordinateCode or worldPosition',)
    }


    // 2. 罗盘航向 → Three.js 弧度
    const headingRad = THREE.MathUtils.degToRad(90 - options.headingDegrees)

    // 3. 速度：节 → 场景单位/秒
    const metersToScene = options.metersToScene ?? METERS_TO_SCENE
    const speedScene = (options.speedKnots * 1852 * metersToScene) / 3600

    // 4. 加载模型
    const loader = new GLTFLoader()
    const gltf = await loader.loadAsync(options.modelUrl)
    const model = gltf.scene
    const size = new THREE.Box3().setFromObject(model, true).getSize(new THREE.Vector3())
    if (size.z > size.x) model.rotation.y = Math.PI / 2

    // Keep the scaling axes fixed after the imported model's heading is corrected.
    const visual = new THREE.Group()
    visual.add(model)
    normalizeObjectToRealDimensions(visual, options.realDimensions ?? {
      length: CARGO_MODEL_LENGTH_SCENE,
      draft: LIBERTY_SHIP_REAL_DRAFT_METERS * CARGO_MODEL_LENGTH_SCENE / LIBERTY_SHIP_REAL_LENGTH_METERS,
    }, true)

    visual.traverse((child) => {
      if (!(child instanceof THREE.Mesh)) return
      const materials = Array.isArray(child.material) ? child.material : [child.material]
      for (const material of materials) {
        if (material instanceof THREE.MeshStandardMaterial) {
          material.roughness = 0.5
          material.metalness = 0.3
          material.needsUpdate = true
        }
      }
    })

    // 5. 读取归一化后的模型尺寸
    const bbox = new THREE.Box3().setFromObject(visual, true)
    const modelSize = bbox.getSize(new THREE.Vector3())

    // 6. 创建根节点
    const root = new THREE.Group()
    root.position.copy(initialPosition)
    root.rotation.y = headingRad
    root.add(visual)

    // 7. 添加到场景
    engine.scene.add(root)

    //8. 向模型管理器注册模型
    options.entityRegistry.register({
      id: options.id,
      type: 'cargoShip',
      root: root
    })

    const ship = new CargoShipController(
      options.id,
      root,
      visual,
      headingRad,
      speedScene,
      modelSize.x,
      modelSize.y,
      options.entityRegistry,
    )
    ship.propellers = findPropellerMeshes(visual, {
      axis: 'x',
      tailSign: -1,
      maxPropellers: 2,
      label: 'cargo ship',
    })

    return ship
  }

  // ==================== 构造函数 ====================

  constructor(
    id: string,
    root: THREE.Group,
    visual: THREE.Object3D,
    heading: number,
    speed: number,
    modelLength: number,
    modelHeight: number,
    entityRegistry: GameEntityRegistry
  ) {
    this.id = id
    this.root = root
    this.visual = visual
    this.heading = heading
    this.currentSpeed = speed
    this.modelLength = modelLength
    this.modelHeight = modelHeight
    this.entityRegistry = entityRegistry
  }

  // ==================== 每帧更新 ====================

  update(delta: number): void {
    if (this.isDestroyed) {
      this.updateSinking(delta)
      return
    }

    if (Math.abs(this.currentSpeed) < 0.0001) return
    updatePropellerRotation(this.propellers, this.currentSpeed, delta, {
      axis: 'x',
      spinMultiplier: 26,
      directionMultiplier: -1,
    })

    if (this.isPhysicsControlled) return

    this.root.rotation.y = this.heading

    this.movementDelta.set(
      Math.cos(this.heading) * this.currentSpeed * delta,
      0,
      -Math.sin(this.heading) * this.currentSpeed * delta,
    )
    this.root.position.add(this.movementDelta)
  }

  /** 跟随海面波浪高度 */
  updateHeight(sampledWaterHeight: number): void {
    if (this.isPhysicsControlled) return
    if (this.isDestroyed) return
    this.root.position.y = sampledWaterHeight
    this.visual.rotation.x = THREE.MathUtils.damp(this.visual.rotation.x, 0, 1.8, 1 / 60)
    this.visual.rotation.z = THREE.MathUtils.damp(this.visual.rotation.z, 0, 1.8, 1 / 60)
  }

  /** 跟随海面高度与法线姿态 */
  updateSurface(sample: OceanSurfaceSample, delta: number): void {
    if (this.isPhysicsControlled) return
    if (this.isDestroyed) return
    this.root.position.y = sample.height
    this.updateWaveAttitudeFromNormal(sample.normal)
    this.visual.rotation.z = THREE.MathUtils.damp(this.visual.rotation.z, this.wavePitch, 1.65, delta)
    this.visual.rotation.x = THREE.MathUtils.damp(this.visual.rotation.x, this.waveRoll, 1.65, delta)
  }

  /** 标记被摧毁 */
  destroy(): void {
    if (this.isDestroyed) return
    this.isDestroyed = true
    this.currentSpeed = 0
  }

  enablePhysicsControl(): void {
    this.isPhysicsControlled = true
  }

  private updateSinking(delta: number): void {
    if (this.isSink) return

    const targetY = -SINK_DEPTH
    const sinkSpeed = 3 // 场景单位/秒

    this.visual.rotation.z = THREE.MathUtils.damp(
      this.visual.rotation.z,
      this.sinkPitch,
      0.2,
      delta,
    )

    const isCapsized = Math.abs(this.visual.rotation.z - this.sinkPitch) <= 0.01
    if (!isCapsized) return

    this.visual.rotation.z = this.sinkPitch
    this.root.position.y = Math.max(
      this.root.position.y - sinkSpeed * delta,
      targetY,
    )

    if (Math.abs(this.root.position.y - targetY) <= 0.5) {
      this.root.position.y = targetY
      this.visual.rotation.z = this.sinkPitch
      this.isSink = true
    }
  }

  private updateWaveAttitudeFromNormal(normalInput: THREE.Vector3): void {
    const normal = normalInput.clone().normalize()
    const normalY = Math.max(normal.y, 0.2)
    const gradientX = -normal.x / normalY
    const gradientZ = -normal.z / normalY
    const forwardX = Math.cos(this.heading)
    const forwardZ = -Math.sin(this.heading)
    const rightX = Math.sin(this.heading)
    const rightZ = Math.cos(this.heading)
    const slopeForward = gradientX * forwardX + gradientZ * forwardZ
    const slopeRight = gradientX * rightX + gradientZ * rightZ
    const maxPitch = THREE.MathUtils.degToRad(LIBERTY_SHIP_MAX_PITCH_DEGREES)
    const maxRoll = THREE.MathUtils.degToRad(LIBERTY_SHIP_MAX_ROLL_DEGREES)
    this.wavePitch = THREE.MathUtils.clamp(Math.atan(slopeForward), -maxPitch, maxPitch)
    this.waveRoll = THREE.MathUtils.clamp(-Math.atan(slopeRight), -maxRoll, maxRoll)
  }

  handleCollision(_event: CollisionEvent, self: CollisionEntitySnapshot): void {
    // console.log(`[collision:${self.type}] ${self.id}`)

    //Test
    // console.log(`Hi this carship! a type: ${_event.a.type}, b type: ${_event.b.type}`)


    //碰撞情景
    let CollisionSituation: CollisionSituationType
    CollisionSituation = CollisionDecision(_event)

    switch (CollisionSituation) {
      case CollisionSituationType.Submarine_Hits_Submarine:
        break


      case CollisionSituationType.Submarine_Hits_Cargoship:
        //货船航向航速不变
        break

      case CollisionSituationType.Cargoship_Hits_Cargoship:
        // 碰撞兜底：减速并小角度避让，避免直接反向导致船队混乱。
        this.currentSpeed *= 0.35
        this.heading += THREE.MathUtils.degToRad(18)
        break

      case CollisionSituationType.Torpedor_Hits_Submarine:
        break


      case CollisionSituationType.Torpedor_Hits_Cargoship:

        //货船被击沉
        this.destroy()

        //向后端更新Convoy信息，该船被击沉

        break

      default:
        break

    }


  }

  /** 释放资源 */
  dispose(): void {
    this.entityRegistry.unregister(this.id)
    this.root.removeFromParent()
    disposeObject(this.visual)
  }
}
