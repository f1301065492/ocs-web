<template>
	<div class="files-page">
		<a-card>
			<template #title>
				<a-space>
					<FolderOpenIcon />
					<span>文件管理</span>
				</a-space>
			</template>
			<template #extra>
				<a-space>
					<a-button size="small" @click="goUp">上级目录</a-button>
					<a-button size="small" @click="reload">刷新</a-button>
					<a-button size="small" type="primary" @click="pickUpload">上传文件</a-button>
					<a-button size="small" @click="backToApp">返回管理界面</a-button>
				</a-space>
			</template>

			<div class="path-row">
				<a-input v-model="pathInput" size="small" @press-enter="load(pathInput)">
					<template #prefix><FolderIcon /></template>
				</a-input>
				<a-button size="small" @click="load(pathInput)">打开</a-button>
			</div>

			<a-spin :loading="loading" style="width: 100%">
				<div class="file-list">
					<div class="file-row file-head">
						<span class="name">名称</span>
						<span class="size">大小</span>
						<span class="time">修改时间</span>
						<span class="actions">操作</span>
					</div>
					<div v-for="entry of entries" :key="entry.path" class="file-row">
						<span class="name">
							<FolderIcon v-if="entry.isDirectory" class="icon" />
							<FileIcon v-else class="icon" />
							<a v-if="entry.isDirectory" @click="load(entry.path)">{{ entry.name }}</a>
							<span v-else>{{ entry.name }}</span>
						</span>
						<span class="size">{{ entry.isDirectory ? '-' : sizeText(entry.size) }}</span>
						<span class="time">{{ timeText(entry.mtimeMs) }}</span>
						<span class="actions">
							<a v-if="!entry.isDirectory" :href="downloadUrl(entry.path)" target="_blank">下载</a>
							<a class="danger" @click="remove(entry)">删除</a>
						</span>
					</div>
					<a-empty v-if="!loading && entries.length === 0" description="目录为空" />
				</div>
			</a-spin>
		</a-card>
		<input ref="uploadRef" type="file" multiple style="display: none" @change="onUpload" />
	</div>
</template>

<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { Message, Modal } from '@arco-design/web-vue';
import { FileIcon, FolderIcon, FolderOpenIcon } from 'lucide-vue-next';
import { csrfHeaders } from '../utils/csrf';

interface Entry {
	name: string;
	path: string;
	isDirectory: boolean;
	size: number;
	mtimeMs: number;
}

const pathInput = ref('/data/downloads');
const entries = ref<Entry[]>([]);
const loading = ref(false);
const uploadRef = ref<HTMLInputElement>();

function readPathFromHash(): string {
	const query = location.hash.split('?')[1];
	if (query) {
		const value = new URLSearchParams(query).get('path');
		if (value) return value;
	}
	return '/data/downloads';
}

async function load(target: string): Promise<void> {
	loading.value = true;
	try {
		const response = await fetch(`/api/files/list?path=${encodeURIComponent(target)}`, {
			credentials: 'same-origin'
		});
		if (response.status === 401) {
			location.href = '/login';
			return;
		}
		const data = await response.json();
		if (!response.ok) throw new Error(data?.error?.message || '读取目录失败');
		pathInput.value = data.path;
		entries.value = (data.entries || []).sort((a: Entry, b: Entry) => {
			if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
			return a.name.localeCompare(b.name);
		});
	} catch (e: any) {
		Message.error(e?.message || String(e));
	} finally {
		loading.value = false;
	}
}

function goUp(): void {
	const path = pathInput.value.replace(/[\\/][^\\/]+[\\/]?$/, '');
	load(path || '/');
}

function reload(): void {
	load(pathInput.value);
}

function downloadUrl(path: string): string {
	return `/api/files/download?path=${encodeURIComponent(path)}`;
}

function pickUpload(): void {
	uploadRef.value?.click();
}

async function onUpload(): Promise<void> {
	const files = Array.from(uploadRef.value?.files || []);
	if (!files.length) return;
	const form = new FormData();
	for (const file of files) form.append('files', file);
	try {
		const response = await fetch(`/api/files/upload?dir=${encodeURIComponent(pathInput.value)}`, {
			method: 'POST',
			body: form,
			headers: csrfHeaders(),
			credentials: 'same-origin'
		});
		const data = await response.json();
		if (!response.ok) throw new Error(data?.error?.message || '上传失败');
		Message.success(`已上传 ${files.length} 个文件`);
		reload();
	} catch (e: any) {
		Message.error(e?.message || String(e));
	} finally {
		if (uploadRef.value) uploadRef.value.value = '';
	}
}

function remove(entry: Entry): void {
	Modal.confirm({
		title: '删除文件',
		content: `确定删除 ${entry.name}？此操作不可恢复。`,
		okText: '删除',
		okButtonProps: { status: 'danger' },
		async onOk() {
			const response = await fetch(`/api/files/delete?path=${encodeURIComponent(entry.path)}`, {
				method: 'DELETE',
				headers: csrfHeaders(),
				credentials: 'same-origin'
			});
			if (!response.ok) {
				const data = await response.json().catch(() => ({}));
				throw new Error(data?.error?.message || '删除失败');
			}
			Message.success('已删除');
			reload();
		}
	});
}

function sizeText(size: number): string {
	if (size >= 1024 * 1024 * 1024) return (size / 1024 / 1024 / 1024).toFixed(2) + ' GB';
	if (size >= 1024 * 1024) return (size / 1024 / 1024).toFixed(2) + ' MB';
	if (size >= 1024) return (size / 1024).toFixed(1) + ' KB';
	return size + ' B';
}

function timeText(time: number): string {
	if (!time) return '-';
	return new Date(time).toLocaleString();
}

function backToApp(): void {
	location.href = '/';
}

onMounted(() => {
	const path = readPathFromHash();
	pathInput.value = path;
	load(path);
});
</script>

<style scoped lang="less">
.files-page {
	padding: 16px;
	min-height: 100vh;
	background: #f2f3f5;
}

.path-row {
	display: flex;
	gap: 8px;
	margin-bottom: 12px;
}

.file-list {
	border: 1px solid #e5e6eb;
	border-radius: 8px;
	overflow: hidden;
}

.file-row {
	display: grid;
	grid-template-columns: 1fr 120px 180px 140px;
	gap: 8px;
	align-items: center;
	padding: 9px 12px;
	border-bottom: 1px solid #f2f3f5;
	font-size: 13px;

	&:last-child {
		border-bottom: 0;
	}

	&.file-head {
		background: #f7f8fa;
		color: #86909c;
		font-size: 12px;
	}
}

.name {
	display: flex;
	align-items: center;
	gap: 8px;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;

	.icon {
		width: 16px;
		height: 16px;
		color: #86909c;
		flex-shrink: 0;
	}
}

.size,
.time {
	color: #86909c;
	font-size: 12px;
}

.actions {
	display: flex;
	gap: 12px;
	font-size: 12px;

	a {
		cursor: pointer;
	}

	.danger {
		color: #f53f3f;
	}
}

@media (max-width: 600px) {
	.files-page {
		padding: 8px;
	}

	.files-page :deep(.arco-card-header) {
		flex-wrap: wrap;
		align-items: flex-start;
		row-gap: 8px;
	}

	.files-page :deep(.arco-card-header-extra) {
		width: 100%;
	}

	.files-page :deep(.arco-card-header-extra .arco-space) {
		flex-wrap: wrap;
	}

	.file-row {
		grid-template-columns: minmax(0, 1fr) 64px 76px;
	}

	.file-row .time {
		display: none;
	}
}
</style>
