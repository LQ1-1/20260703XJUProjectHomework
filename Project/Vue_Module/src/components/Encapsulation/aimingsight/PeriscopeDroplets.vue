<script setup lang="ts">
import { onMounted, onBeforeUnmount, shallowRef } from 'vue'
import type { GameEngine } from '../engine/GameEngine'

const props = defineProps<{ engine: GameEngine }>()
const drops = shallowRef<{ id: number; style: Record<string, string> }[]>([])
let submerged = false
let nextId = 0
const between = (low: number, high: number) => low + Math.random() * (high - low)

function leaveDroplets() {
  const count = Math.floor(between(10, 15))
  const phase = between(0, Math.PI * 2)
  drops.value = Array.from({ length: count }, (_, i) => {
    const angle = phase + (i + between(0, 0.6)) * Math.PI * 2 / count
    const radius = between(15, 38)
    const size = between(0.65, 1.6)
    return {
      id: nextId++,
      style: {
        left: (50 + radius * Math.cos(angle)) + '%',
        top: (46 + radius * Math.sin(angle)) + '%',
        width: size + '%',
        height: size * between(1.15, 1.65) + '%',
        transform: 'rotate(' + between(-4, 4) + 'deg)',
        '--fall': between(9, 24) + 'vmin',
        '--delay': between(0.15, 1.6) + 's',
        '--duration': between(4.5, 8) + 's',
      },
    }
  })
}

const waterContact = {
  update() {
    const depth = props.engine.cameraWaterDepthMeters
    if (!submerged && depth > 0.025) {
      submerged = true
      drops.value = []
    } else if (submerged && depth <= 0) {
      submerged = false
      leaveDroplets()
    }
  },
}

onMounted(() => props.engine.addUpdatable(waterContact))
onBeforeUnmount(() => props.engine.removeUpdatable(waterContact))
</script>

<template>
  <div class="lens-water" aria-hidden="true">
    <span v-for="drop in drops" :key="drop.id" class="run" :style="drop.style"><i /></span>
  </div>
</template>

<style scoped>
.lens-water {
  position: absolute;
  inset: 0;
  margin: auto;
  width: min(92vw, 92vh);
  height: min(92vw, 92vh);
  border-radius: 50%;
  overflow: hidden;
  pointer-events: none;
}

.run {
  position: absolute;
  transform-origin: center;
}

.run::before {
  content: '';
  position: absolute;
  left: 32%;
  top: 50%;
  width: 36%;
  height: var(--fall);
  border-radius: 55% 45% 48% 52% / 12% 18% 10% 9%;
  background: linear-gradient(90deg, #12303b24, #d3f3ff42 27%, #efffff18 60%, #c8f1ff55);
  transform-origin: top;
  animation: draw-streak var(--duration) ease-in var(--delay) both,
    dry-streak 2.4s ease-out calc(var(--delay) + var(--duration)) forwards;
}

.run i {
  position: absolute;
  inset: 0;
  border-radius: 52% 48% 56% 44% / 64% 65% 35% 36%;
  background: radial-gradient(ellipse at 32% 24%, #fff9, transparent 27%),
    linear-gradient(145deg, #e8faff32, #10313b35 60%, #e9ffff68);
  box-shadow: inset -1px -1px 2px #102e3577, inset 1px 1px 2px #fff8, 0 1px 2px #0a232c55;
  backdrop-filter: blur(1.5px);
  animation: slide-down var(--duration) ease-in var(--delay) both;
}

@keyframes slide-down {
  0% { transform: translate(0, 0); opacity: 0.9; }
  35% { transform: translateY(calc(var(--fall) * 0.15)) scaleY(1.12); }
  75% { opacity: 0.77; }
  100% { transform: translateY(var(--fall)); opacity: 0; }
}
/* The wet edge follows the same distance and timing as the bead. */
@keyframes draw-streak {
  0% { transform: scaleY(0); }
  35% { transform: scaleY(0.15); }
  100% { transform: scaleY(1); }
}

@keyframes dry-streak {
  from { opacity: 1; scale: 1 1; }
  to { opacity: 0; scale: 0.4 1; }
}
</style>
