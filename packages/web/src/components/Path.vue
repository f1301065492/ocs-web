<template>
	<div>
		<Description
			:label="label"
			:desc="realPath"
			:text-class="'pointer'"
			:text-style="{ fontSize: '12px' }"
			@click="openFileManager(realPath)"
		>
		</Description>
	</div>
</template>

<script setup lang="ts">
import { ref, toRefs, onMounted } from 'vue';
import Description from './Description.vue';
import { remote } from '../utils/remote';
import { store } from '../store';
import { openFileManager } from '../utils/viewer';

interface PathProps {
	name: keyof typeof store.paths;
	label: string;
	setting?: boolean;
}

const props = withDefaults(defineProps<PathProps>(), {
	setting: false
});

const { label, name } = toRefs(props);
const realPath = ref('');

onMounted(async () => {
	realPath.value = store.paths[name.value] ? await remote.path.call('resolve', store.paths[name.value]) : '无';
});
</script>

<style scoped lang="less"></style>
