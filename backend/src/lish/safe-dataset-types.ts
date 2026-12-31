export interface DatasetContentGuard {
	size: number;
	modified: string;
	changed: string;
	checksum: string;
}

/** Identity is compared within one filesystem; sizes must remain safe JavaScript integers. */
export interface DatasetEntryInfo {
	identity: string;
	device?: string;
	kind: 'file' | 'directory' | 'other';
	size: number;
	links: number;
	modified?: string;
	changed?: string;
}

/** An opened file stays attached to the object checked by the caller, not its pathname. */
export interface DatasetFileHandle {
	stat(): Promise<DatasetEntryInfo>;
	read(buffer: Uint8Array, position: number): Promise<number>;
	write(buffer: Uint8Array, position: number): Promise<number>;
	truncate(size: number): Promise<void>;
	/** Give another file the permissions of this one, where the system has such and the disk takes them. */
	copyPermissionsTo?(target: DatasetFileHandle): Promise<void>;
	close(): Promise<void>;
}

/** Child names are single validated components; adapters never follow child links. */
export interface DatasetDirectoryHandle {
	stat(): Promise<DatasetEntryInfo>;
	openDirectory(name: string): Promise<DatasetDirectoryHandle>;
	createDirectory(name: string): Promise<DatasetDirectoryHandle>;
	openFile(name: string, mode: 'read' | 'write' | 'create'): Promise<DatasetFileHandle>;
	linkFileTo?(name: string, destination: DatasetDirectoryHandle, expectedIdentity: string): Promise<void>;
	checkFileForCopyMove?(name: string, expectedIdentity: string): Promise<void>;
	/** Give the file `by` the name of another one in the directory, which is never without a file on the way. */
	replaceFile?(name: string, by: string, expectedIdentity: string): Promise<void>;
	/** `confirm` is asked last, when nothing but the removal is left to do; what it throws keeps the file. */
	removeFile(name: string, expectedIdentity: string, guard?: DatasetContentGuard, confirm?: () => Promise<void>): Promise<void>;
	removeDirectory(name: string, expectedIdentity: string): Promise<void>;
	close(): Promise<void>;
}
