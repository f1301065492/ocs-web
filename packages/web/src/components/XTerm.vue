<template>
	<div ref="xtermRef" class="xterm-container" />
</template>

<script setup lang="ts">
import { ref, onMounted, onUnmounted } from 'vue';
import 'xterm/css/xterm.css';

import { XTerm } from '../utils/xterm';
import { Process } from '../utils/process';
import { rpc } from '../utils/remote';

const props = defineProps<{
	uid: string;
}>();

const xterm = new XTerm();
const xtermRef = ref();
let offLog: (() => void) | undefined;

onMounted(() => {
	openXTerm();
});

onUnmounted(() => {
	offLog?.();
	rpc.unsubscribeLogs(props.uid);
});

function openXTerm() {
	const process = Process.from(props.uid);
	xterm.open(xtermRef.value as HTMLElement);
	xterm.clear();

	for (const log of process?.logs || []) {
		xterm.write(log);
	}

	rpc.subscribeLogs(props.uid);
	offLog = rpc.on('log', (data: { line: string }, uid?: string) => {
		if (uid === props.uid && data?.line) xterm.write(data.line);
	});

	xterm.fit();
}
</script>

<style scoped lang="less">
.xterm-container {
	overflow: hidden;
	height: 200px;
	border-radius: 4px;
	padding: 12px;
	background-color: #32302f;
}
</style>
