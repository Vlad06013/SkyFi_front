<template>
  <EntityMenu
    :open="open"
    :top="top"
    :right="right"
    :items="items"
    @close="emit('close')"
    @action="emit('action', $event)"
  />
  <MediaActionSheet
    :sheet="bindMode ? null : sheet"
    :entity="entity"
    @update:sheet="emit('update:sheet', $event)"
  />
  <BindPicker :mode="bindMode" :entity="entity" @close="emit('update:sheet', null)" />
</template>

<script src="./MediaOverlays.ts" lang="ts"></script>
