<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { FluxKit, type FluxKitOptions } from 'fluxkit-player';

const props = defineProps<{
  src: string;
  options?: FluxKitOptions;
}>();

const el = ref<HTMLDivElement>();
let player: FluxKit | null = null;

onMounted(() => {
  if (!el.value) return;
  player = new FluxKit(el.value, {
    autoplay: true,
    muted: true,
    ...props.options,
  });
  player.on('error', (err) => console.error('[fluxkit]', err));
  void player.load(props.src).catch(console.error);
});

watch(
  () => props.src,
  (src) => {
    if (player) void player.load(src).catch(console.error);
  },
);

onBeforeUnmount(() => {
  player?.destroy();
  player = null;
});
</script>

<template>
  <div ref="el" class="flux-player" />
</template>

<style scoped>
.flux-player {
  width: 100%;
  aspect-ratio: 16 / 9;
  background: #000;
}
</style>
