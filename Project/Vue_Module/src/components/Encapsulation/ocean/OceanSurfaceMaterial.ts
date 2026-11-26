import * as THREE from 'three'
import { SUBMERGED_BACKGROUND } from '../constant/sceneUnits'

interface OceanSurfaceMaterialOptions {
  displacement: THREE.Texture
  surface: THREE.Texture
  reflection: THREE.Texture
  transmission: THREE.Texture
  transmissionDepth: THREE.DepthTexture
  reflectionMatrix: THREE.Matrix4
  patchSize: number
  resolution: number
  sunDirection: THREE.Vector3
}

export function createOceanSurfaceMaterial(options: OceanSurfaceMaterialOptions): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    fog: true,
    side: THREE.DoubleSide,
    uniforms: {
      ...THREE.UniformsUtils.clone(THREE.UniformsLib.fog),
      uDisplacement: { value: options.displacement },
      uSurface: { value: options.surface },
      uReflection: { value: options.reflection },
      uTransmission: { value: options.transmission },
      uTransmissionDepth: { value: options.transmissionDepth },
      uCameraNear: { value: 0.05 },
      uCameraFar: { value: 1200 },
      uMetersPerUnit: { value: 1 },
      uCameraDepth: { value: 0 },
      uMirrorMatrix: { value: options.reflectionMatrix },
      uPatchSize: { value: options.patchSize },
      uTexelOffset: { value: 0.5 / options.resolution },
      uOceanColor: { value: new THREE.Color(0x177286) },
      uUnderwaterColor: { value: SUBMERGED_BACKGROUND.clone() },
      uSkyColor: { value: new THREE.Color(0x9fd8f2) },
      uSunDirection: { value: options.sunDirection.clone().normalize() },
      uSunlight: { value: 1 },
      uFoaminess: { value: 0.55 },
      uTime: { value: 0 },
      uHasReflection: { value: false },
    },
    vertexShader: `
      uniform sampler2D uDisplacement;
      uniform float uPatchSize;
      uniform float uTexelOffset;
      uniform mat4 uMirrorMatrix;
      varying vec3 vWorldPosition;
      varying vec2 vWaveUv;
      varying vec4 vMirrorPosition;
      varying vec4 vScreenPosition;
      #include <fog_pars_vertex>

      void main() {
        vec4 world = modelMatrix * vec4(position, 1.0);
        vWaveUv = world.xz / uPatchSize + 0.5 + uTexelOffset;
        world.xyz += texture2D(uDisplacement, vWaveUv).xyz;
        vWorldPosition = world.xyz;
        vMirrorPosition = uMirrorMatrix * vec4(world.x, 0.0, world.z, 1.0);
        vec4 mvPosition = viewMatrix * world;
        vScreenPosition = projectionMatrix * mvPosition;
        gl_Position = vScreenPosition;
        #include <fog_vertex>
      }
    `,
    fragmentShader: `
      uniform sampler2D uSurface;
      uniform sampler2D uReflection;
      uniform sampler2D uTransmission;
      uniform sampler2D uTransmissionDepth;
      uniform float uCameraNear;
      uniform float uCameraFar;
      uniform float uMetersPerUnit;
      uniform float uCameraDepth;
      uniform vec3 uOceanColor;
      uniform vec3 uUnderwaterColor;
      uniform vec3 uSkyColor;
      uniform vec3 uSunDirection;
      uniform float uSunlight;
      uniform float uFoaminess;
      uniform float uTime;
      uniform bool uHasReflection;
      varying vec3 vWorldPosition;
      varying vec2 vWaveUv;
      varying vec4 vMirrorPosition;
      varying vec4 vScreenPosition;
      #include <fog_pars_fragment>

      vec2 ripple(vec2 p, vec2 direction, float frequency, float speed) {
        vec2 across = vec2(-direction.y, direction.x);
        float warp = 1.8 * sin(dot(p, across) * 0.43 + speed * uTime * 0.13)
          + 0.85 * sin(dot(p, direction + across) * 0.31 - speed * uTime * 0.21);
        float phase = dot(p, direction) * frequency + uTime * speed + warp;
        return direction * cos(phase) / (1.0 + 2.0 * fwidth(phase));
      }

      float viewDepth(float d) {
        return (uCameraNear * uCameraFar) / mix(uCameraFar, uCameraNear, d);
      }

      vec3 waterTransmittance(float pathMeters) {
        return exp(-pathMeters * vec3(0.18, 0.052, 0.033));
      }

      void main() {
        vec3 toEye = cameraPosition - vWorldPosition;
        float distanceToEye = max(length(toEye), 0.001);
        vec3 viewDir = toEye / distanceToEye;
        vec4 wave = texture2D(uSurface, vWaveUv);
        vec2 p = vWorldPosition.xz;
        vec2 ripples = ripple(p, vec2(0.8, 0.6), 1.7, -2.9)
          + 0.65 * ripple(p, vec2(-0.48, 0.88), 3.9, -4.4)
          + 0.37 * ripple(p, vec2(0.22, -0.98), 7.2, -5.7)
          + 0.45 * ripple(p, vec2(-0.91, -0.41), 2.73, -3.6);
        float detail = 1.0 - smoothstep(28.0, 290.0, distanceToEye);
        vec3 normal = normalize(vec3(wave.xz * mix(0.45, 1.0, detail)
          + ripples * 0.095 * detail, max(wave.y, 0.14)).xzy);
        float noV = clamp(dot(normal, viewDir), 0.0, 1.0);
        float fresnel = 0.0204 + 0.9796 * pow(1.0 - noV, 5.0);
        vec3 reflected = uSkyColor;
        if (uHasReflection && vMirrorPosition.w > 0.01) {
          vec2 uv = vMirrorPosition.xy / vMirrorPosition.w;
          uv += normal.xz * mix(0.014, 0.039, noV);
          vec2 edge = min(uv, 1.0 - uv);
          float weight = smoothstep(0.0, 0.045, min(edge.x, edge.y));
          reflected = mix(reflected, texture2D(uReflection, clamp(uv, 0.001, 0.999)).rgb, weight);
        }

        vec3 halfVector = normalize(uSunDirection + viewDir);
        float noH = max(dot(normal, halfVector), 0.0);
        float glint = (1.35 * pow(noH, 185.0) + 0.15 * pow(noH, 28.0))
          * smoothstep(-0.06, 0.25, dot(normal, uSunDirection));
        float transmission = 0.65 + 0.38 * noV + 0.18 * max(dot(normal, uSunDirection), 0.0);
        vec3 color = mix(uOceanColor * transmission, reflected, fresnel);
        color += vec3(1.0, 0.86, 0.66) * glint * uSunlight;

        float breakup = sin(p.x * 1.1 + sin(p.y * 1.8)) * sin(p.y * 1.5 - uTime * 0.7);
        float foam = smoothstep(0.10, 0.29, wave.a + breakup * 0.05)
          * uFoaminess * (1.0 - smoothstep(300.0, 950.0, distanceToEye));
        color = mix(color, mix(vec3(0.045, 0.073, 0.09), vec3(0.76, 0.88, 0.9), uSunlight), foam);
        vec2 screenUv = 0.5 + 0.5 * vScreenPosition.xy / vScreenPosition.w;
        vec2 viewSlope = (viewMatrix * vec4(normal - vec3(0.0, 1.0, 0.0), 0.0)).xy;
        vec2 refractedUv = clamp(screenUv + viewSlope * 0.038, 0.002, 0.998);
        if (gl_FrontFacing && uCameraDepth <= 0.0) {
          float depth = texture2D(uTransmissionDepth, refractedUv).r;
          // Shorelines and hulls can shift across the waterline when distorted.
          if (viewDepth(depth) <= vScreenPosition.w) {
            refractedUv = screenUv;
            depth = texture2D(uTransmissionDepth, refractedUv).r;
          }
          if (depth < 0.999999 && viewDepth(depth) > vScreenPosition.w) {
            float path = (viewDepth(depth) - vScreenPosition.w)
              * distanceToEye / vScreenPosition.w * uMetersPerUnit;
            vec3 throughWater = waterTransmittance(path);
            vec3 objectColor = texture2D(uTransmission, refractedUv).rgb;
            vec3 waterColor = mix(uUnderwaterColor, objectColor, throughWater);
            color = mix(color, mix(waterColor, reflected, fresnel), (1.0 - foam) * 0.85);
          }
        } else if (!gl_FrontFacing) {
          float exitCosine = clamp(dot(normal, -viewDir), 0.0, 1.0);
          // The critical angle limits which rays can escape the water into air.
          float window = smoothstep(0.64, 0.72, exitCosine);
          vec3 sky = uSkyColor;
          if (uCameraDepth > 0.0 && window > 0.001) {
            sky = texture2D(uTransmission, refractedUv).rgb;
          }
          float lightPath = distanceToEye * uMetersPerUnit;
          vec3 attenuation = waterTransmittance(lightPath * 0.72);
          vec3 scatter = uUnderwaterColor * (0.68 + 0.10 * detail);
          color = scatter + window * sky * attenuation;

          if (uCameraDepth > 0.0 && uSunlight > 0.001) {
            // Trace a short column of water towards the surface. Samples along
            // the same refracted sun ray share a moving patch of wave-focused light.
            vec3 sunRay = refract(-uSunDirection, vec3(0.0, 1.0, 0.0), 1.0 / 1.333);
            float stepMeters = min(lightPath, 36.0) / 6.0;
            float shafts = 0.0;
            for (int i = 0; i < 6; i++) {
              float travel = (float(i) + 0.5) * stepMeters;
              float depth = max(0.0, uCameraDepth + viewDir.y * travel);
              vec2 entry = cameraPosition.xz * uMetersPerUnit - viewDir.xz * travel
                - sunRay.xz * depth / max(-sunRay.y, 0.1);
              float crest = sin(dot(entry, vec2(0.29, 0.12)) + uTime * 0.47
                + 1.6 * sin(entry.y * 0.17 - uTime * 0.22));
              float focus = smoothstep(0.65, 1.0, crest)
                * (0.55 + 0.45 * sin(entry.x * 0.19 - entry.y * 0.23 - uTime * 0.31));
              shafts += focus * exp(-0.075 * depth - 0.06 * travel) * stepMeters;
            }
            float forwardScatter = pow(max(dot(viewDir, sunRay), 0.0), 3.0);
            color += vec3(0.022, 0.053, 0.055) * shafts * uSunlight
              * (0.22 + 0.78 * forwardScatter) * smoothstep(0.0, 0.16, uSunDirection.y);
          }
          color += uOceanColor * foam * uSunlight * attenuation * 0.42;
        }
        gl_FragColor = vec4(color, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
        #include <fog_fragment>
      }
    `,
  })
}
