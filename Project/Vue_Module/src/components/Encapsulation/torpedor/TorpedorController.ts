/**
 * TorpedorController — 鱼雷控制器
 *
 * 鱼雷从发射位置沿初始航向直线运动，恒定速度。
 * 有最大存活时间，超时自动标记为过期。
 *
 * 使用方式（静态工厂）：
 *   const torpedo = await TorpedorController.create({...})
 *   engine.addUpdatable(torpedo)
 *   // 每帧 torpedo.update(delta) 由 GameEngine 调用
 *   if (torpedo.isExpired) { ... }
 */
import * as THREE from 'three'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import type { Updatable, GameEngine } from '../engine/GameEngine'
import type { CollisionEntitySnapshot, CollisionEvent } from '../modules/hitdetect'
import { CollisionDecision, CollisionSituationType } from '../modules/hitdetect.ts'
import {
  normalizeObjectToRealDimensions,
  normalizeSubmarine,
  disposeObject,
  type ModelRealDimensions,
} from '../modules/modelUtils'
import { findPropellerMeshes, updatePropellerRotation } from '../modules/propellerAnimation'
import { PropellerBubbleTrail } from '../modules/propellerBubbleTrail'
import { MODEL_LENGTH_SCENE, METERS_TO_SCENE, SCENE_TO_METERS, GAME_SPEED_MULTIPLIER } from '../constant/sceneUnits'
import { GameEntityRegistry } from '../entitymanager/GameEntityRegistry.ts'
import { TorpedoExplosion } from '../ExplosionSplashEffect/explosionSplashEffect.ts'
import PlayAudio from '@/common/audiotool/PlayAudio.ts'


/** 鱼雷最大存活时间（秒）G7a */
export const TORPEDO_MAX_LIFETIME_G7A = 220 //G7e鱼雷的动力有效维持时间是3~4分钟
/** 鱼雷航速（场景单位/秒，约 44 节）G7a */
export const TORPEDO_SPEED_G7A = (81_500 * METERS_TO_SCENE * GAME_SPEED_MULTIPLIER) / 3600


/** 鱼雷最大存活时间（秒）G7e */
export const TORPEDO_MAX_LIFETIME_G7E = 324 //G7e鱼雷的动力有效维持时间是5~7分钟
/** 鱼雷航速（场景单位/秒，约 30 节）G7e */
export const TORPEDO_SPEED_G7E = (55_600 * METERS_TO_SCENE * GAME_SPEED_MULTIPLIER) / 3600

export const TORPEDO_FINAL_DEPTH_OFFSET=1.5

export type TorpedoType = 'G7a' | 'G7e'

interface TorpedoConfig {
  speed: number
  maxLifetime: number
}

const TORPEDO_CONFIGS: Record<TorpedoType, TorpedoConfig> = {
  G7a: {
    speed: TORPEDO_SPEED_G7A,
    maxLifetime: TORPEDO_MAX_LIFETIME_G7A,
  },
  G7e: {
    speed: TORPEDO_SPEED_G7E,
    maxLifetime: TORPEDO_MAX_LIFETIME_G7E,
  },
}

//鱼雷只支持传世界坐标作为初始化
export interface TorpedoOptions {
  id: string
  ownerId: string  //鱼雷的发射方

  torpedoType: TorpedoType  //鱼雷类型

  initialPosition: THREE.Vector3
  heading: number
  depth?: number
  initialDepth?: number
  finalDepth?: number
  modelUrl: string

  /** 模型管理对象 */
  entityRegistry: GameEntityRegistry
  metersToScene?: number
  sceneToMeters?: number
  realDimensions?: ModelRealDimensions
  onDispose?: (torpedo: TorpedorController) => void
}

export class TorpedorController implements Updatable {
  public readonly id: string
  public readonly ownerId: string | undefined
  public readonly root: THREE.Group
  public readonly visual: THREE.Object3D
  private propellers: THREE.Object3D[] = []
  private propellerBubbleTrail: PropellerBubbleTrail | undefined
  public readonly modelLength: number
  public readonly modelHeight: number
  public readonly torpedoType: TorpedoType
  public readonly maxLifetime: number
  public onDisposed?: (torpedo: TorpedorController) => void

  /** 保存模型管理对象 */
  private readonly entityRegistry: GameEntityRegistry

  public heading: number
  public currentSpeed: number
  public depth: number
  public initialDepth: number
  public finalDepth: number
  private readonly sceneToMeters: number

  private age = 0
  private movementDelta = new THREE.Vector3()

  private disposed = false  //判断鱼雷模型是否被清理的标志位
  private hit = false //判断鱼雷是否命中船只
  private isPhysicsControlled = false
  private readonly onDispose: ((torpedo: TorpedorController) => void) | undefined

  // ---- 外部引用 ----
  private engine: GameEngine

  constructor(
    engine: GameEngine,
    id: string,
    ownerId: string | undefined,
    root: THREE.Group,
    visual: THREE.Object3D,
    options: {
      torpedoType: TorpedoType,
      heading: number,
      speed: number,
      depth: number,
      initialDepth: number,
      finalDepth: number,
      maxLifetime: number,
      modelLength: number,
      modelHeight: number
      sceneToMeters: number
      onDispose?: (torpedo: TorpedorController) => void
    },
    entityRegistry: GameEntityRegistry
  ) {
    this.engine = engine
    this.id = id
    this.ownerId = ownerId
    this.root = root
    this.visual = visual
    this.modelLength = options.modelLength
    this.modelHeight = options.modelHeight
    this.heading = options.heading
    this.currentSpeed = options.speed
    this.depth = options.depth
    this.initialDepth = options.initialDepth
    this.finalDepth = options.finalDepth
    this.root.rotation.y = this.heading
    this.entityRegistry = entityRegistry
    this.torpedoType = options.torpedoType
    this.maxLifetime = options.maxLifetime
    this.sceneToMeters = options.sceneToMeters
    this.onDispose = options.onDispose
  }

  /** 异步工厂：加载鱼雷模型并创建完整控制器 */
  static async create(
    engine: GameEngine,
    options: TorpedoOptions): Promise<TorpedorController> {
    const metersToScene = options.metersToScene ?? METERS_TO_SCENE
    const sceneToMeters = options.sceneToMeters ?? SCENE_TO_METERS
    const baseConfig = TORPEDO_CONFIGS[options.torpedoType]
    const config = {
      speed: (baseConfig.speed / METERS_TO_SCENE) * metersToScene,
      maxLifetime: baseConfig.maxLifetime,
    }

    const initialDepth = options.initialDepth ?? options.depth ?? 0
    const finalDepth = (options.finalDepth ?? options.depth ?? initialDepth) + TORPEDO_FINAL_DEPTH_OFFSET

    const root = new THREE.Group()
    // 鱼雷不跟随海浪高度，只使用发射点的水平坐标；垂直位置由弹道深度控制。
    root.position.set(options.initialPosition.x, -initialDepth, options.initialPosition.z)

    const loader = new GLTFLoader()
    const gltf = await loader.loadAsync(options.modelUrl)
    const visual = gltf.scene

    // 鱼雷归一化到场景比例
    if (options.realDimensions) {
      normalizeObjectToRealDimensions(visual, options.realDimensions)
    } else {
      normalizeSubmarine(visual, MODEL_LENGTH_SCENE * 0.15, 0)
    }
    visual.traverse((child) => {
      if (!(child instanceof THREE.Mesh)) return
      const materials = Array.isArray(child.material) ? child.material : [child.material]
      for (const material of materials) {
        if (material instanceof THREE.MeshStandardMaterial) {
          material.roughness = 0.3
          material.metalness = 0.7
          material.needsUpdate = true
        }
      }
    })

    const bbox = new THREE.Box3().setFromObject(visual)
    const modelSize = bbox.getSize(new THREE.Vector3())

    root.add(visual)

    //向模型管理器注册模型
    options.entityRegistry.register({
      id: options.id,
      type: 'torpedo',
      root: root
    })

    const torpedo = new TorpedorController(
      engine,
      options.id,
      options.ownerId,
      root,
      visual,
      {
        torpedoType: options.torpedoType,
        heading: options.heading,
        speed: config.speed,
        maxLifetime: config.maxLifetime,
        depth: initialDepth,
        initialDepth,
        finalDepth,
        modelLength: modelSize.x,
        modelHeight: modelSize.y,
        sceneToMeters,
        onDispose: options.onDispose,
      },
      options.entityRegistry,
    )
    torpedo.propellers = findPropellerMeshes(visual, {
      axis: 'x',
      tailSign: -1,
      maxPropellers: 1,
      label: 'torpedo',
    })
    // Mesh origins need not coincide with the propeller hub on imported models.
    const stern = new THREE.Object3D()
    bbox.getCenter(stern.position)
    stern.position.x = bbox.min.x
    root.add(stern)
    torpedo.propellerBubbleTrail = new PropellerBubbleTrail(engine, {
      sources: [stern],
      getSpeed: () => root.position.y < 0 ? torpedo.currentSpeed : 0,
      denseWake: true,
      maxBubbles: 1300,
      emitRate: 215,
      lifetime: [2.6, 4.2],
      size: 0.48,
      opacity: 1,
    })
    engine.scene.add(torpedo.root, torpedo.propellerBubbleTrail.root)
    engine.addUpdatable(torpedo)
    engine.addUpdatable(torpedo.propellerBubbleTrail)

    return torpedo
  }

  /** 鱼雷是否已过期（超时或命中销毁） */
  get isExpired(): boolean {
    return this.disposed || this.age >= this.maxLifetime
  }

  get depthMeters(): number {
    return this.depth * this.sceneToMeters
  }

  get speedKmh(): number {
    return this.currentSpeed * this.sceneToMeters * 3.6
  }

  enablePhysicsControl(): void {
    this.isPhysicsControlled = true
  }

  update(delta: number): void {
    if (this.disposed) return

    this.age += delta

    if (this.isExpired) {
      this.dispose()
      return
    }

    updatePropellerRotation(this.propellers, this.currentSpeed, delta, {
      axis: 'x',
      spinMultiplier: 88,
      directionMultiplier: -1,
    })

    this.depth = this.currentDepthForAge()
    if (!this.isPhysicsControlled) {
      this.movementDelta.set(
        Math.cos(this.heading) * this.currentSpeed * delta,
        0,
        -Math.sin(this.heading) * this.currentSpeed * delta,
      )
      this.root.position.add(this.movementDelta)
      this.root.position.y = -this.depth
    }
  }

  private currentDepthForAge(): number {
    if (this.age <= 7) return this.initialDepth
    if (this.age >= 10) return this.finalDepth

    const progress = (this.age - 7) / 3
    const smoothProgress = progress * progress * (3 - 2 * progress)
    return THREE.MathUtils.lerp(this.initialDepth, this.finalDepth, smoothProgress)
  }

  handleCollision(_event: CollisionEvent, self: CollisionEntitySnapshot): void {
    // console.log(`[collision:${self.type}] ${self.id}`)

    //碰撞情景
    let CollisionSituation: CollisionSituationType
    CollisionSituation = CollisionDecision(_event)

    switch (CollisionSituation) {
      case CollisionSituationType.Submarine_Hits_Submarine:
        break


      case CollisionSituationType.Submarine_Hits_Cargoship:
        break


      case CollisionSituationType.Cargoship_Hits_Cargoship:
        break


      case CollisionSituationType.Torpedor_Hits_Submarine:
        console.log('鱼雷命中潜艇')

        //击沉一艘潜艇
        this.hit = true
        this.currentSpeed = 0

        //播放爆炸动画
        TorpedoExplosion(this.root.position.clone(), this.engine)

        let playAudio0 = new PlayAudio('/assets/audio/TorpedoHit.wav', 4);
        playAudio0.play()

        //上传击沉记录

        //回收鱼雷模型
        this.dispose()
        break

      case CollisionSituationType.Torpedor_Hits_Cargoship:
        console.log('鱼雷命中商船')

        //击沉一艘商船
        this.hit = true
        this.currentSpeed = 0

        //播放爆炸动画
        TorpedoExplosion(this.root.position.clone(), this.engine)

        let playAudio1 = new PlayAudio('/assets/audio/TorpedoHit.wav', 4);
        playAudio1.play()

        //上传击沉记录


        //回收鱼雷模型
        this.dispose()
        break


    }


  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true

    if (this.hit === false) {
      //播放爆炸动画
      TorpedoExplosion(this.root.position.clone(), this.engine)
    }


    this.entityRegistry.unregister(this.id)
    this.onDispose?.(this)
    this.onDisposed?.(this)
    this.propellerBubbleTrail?.dispose()
    this.engine.removeUpdatable(this)
    this.root.removeFromParent()
    disposeObject(this.visual)
  }
}
