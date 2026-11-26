<script setup lang="ts">
import { onBeforeUnmount, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import PlayAudio from '@/common/audiotool/PlayAudio.ts'
import '../../../css/mode.css'

const router = useRouter()
const route = useRoute()
const musicEnabled = ref(false)
let backgroundMusic: PlayAudio | undefined

function toggleMusic(): void {
  if (musicEnabled.value) {
    backgroundMusic?.stop()
    backgroundMusic = undefined
    musicEnabled.value = false
    return
  }

  backgroundMusic = new PlayAudio('/assets/audio/DasBoat2.wav', 116)
  musicEnabled.value = true
  void backgroundMusic.loopTheAudio(true)
}

onBeforeUnmount(() => backgroundMusic?.stop())

function enterOfflineMode(): void {
  void router.push({ name: 'UboatGame_Offline', query: route.query })
}
</script>

<template>
  <main class="mode-container">
    <div class="mode-frame">
      <header class="mode-masthead">
        <div class="mode-identity">
          <span class="mode-identity__mark" aria-hidden="true"></span>
          <span>潜艇模拟器</span>
        </div>
        <button class="mode-audio" type="button" aria-label="入口音乐" :aria-pressed="musicEnabled" @click="toggleMusic">
          <span class="mode-audio__lamp" aria-hidden="true"></span>
          音乐<span>{{ musicEnabled ? '开' : '关' }}</span>
        </button>
      </header>

      <section class="mode-hero" aria-labelledby="mode-title">
        <div class="mode-hero__content">
          <p class="mode-type">TYPE VII D</p>
          <h1 id="mode-title">U-BOOT</h1>
          <p class="mode-subtitle">北大西洋巡航</p>
          <button class="mode-launch" type="button" @click="enterOfflineMode">
            <span><strong>开始巡航</strong><small>离线单人</small></span>
            <span class="mode-launch__arrow" aria-hidden="true">→</span>
          </button>
        </div>
      </section>

      <dl class="mode-controls" aria-label="键盘操作">
        <div><dt><kbd>W</kbd> <kbd>S</kbd></dt><dd>前进 / 倒退</dd></div>
        <div><dt><kbd>A</kbd> <kbd>D</kbd></dt><dd>转向</dd></div>
        <div><dt><kbd>K</kbd> <kbd>L</kbd></dt><dd>上浮 / 下潜</dd></div>
        <div><dt><kbd>F</kbd></dt><dd>瞄准观察</dd></div>
        <div><dt><kbd>SPACE</kbd></dt><dd>发射鱼雷</dd></div>
      </dl>
    </div>
  </main>
</template>
