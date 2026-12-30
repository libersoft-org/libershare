/** Minimal Network stub for unit tests. Satisfies the interface used by Downloader without starting libp2p. */
export class MockNetwork {
	/** Recorded subscribe calls — tests can assert on this. */
	readonly subscribedTopics: Array<{ topic: string; handler: (data: Record<string, unknown>) => void }> = [];

	private handlers = new Map<string, Set<(data: Record<string, unknown>) => void>>();

	subscribe(topic: string, handler: (data: Record<string, unknown>) => void): void {
		if (!this.handlers.has(topic)) this.handlers.set(topic, new Set());
		this.handlers.get(topic)!.add(handler);
		this.subscribedTopics.push({ topic, handler });
	}

	unsubscribeHandler(topic: string, handler: (data: Record<string, unknown>) => void): void {
		this.handlers.get(topic)?.delete(handler);
	}

	async broadcast(_topic: string, _data: Record<string, unknown>): Promise<void> {
		// no-op in tests
	}

	async dialProtocol(_multiaddrs: unknown[], _protocol: string): Promise<never> {
		throw new Error('MockNetwork.dialProtocol: not implemented in unit tests');
	}

	async dialProtocolByPeerId(_peerID: string, _protocol: string): Promise<never> {
		throw new Error('MockNetwork.dialProtocolByPeerId: not implemented in unit tests');
	}

	getTopicPeers(_networkID: string): string[] {
		return [];
	}

	/** Peers the test marks as belonging only to a lishnet we left. */
	readonly dialSuppressed: Set<string> = new Set<string>();

	isDialSuppressed(peerID: string): boolean {
		return this.dialSuppressed.has(peerID);
	}

	/** Peers the test marks as connected without a relay. */
	readonly direct: Set<string> = new Set<string>();

	hasDirectConnection(peerID: string): boolean {
		return this.direct.has(peerID);
	}

	/** Peers handed to {@link hangUpIfLeft}, in order. */
	readonly hungUpIfLeft: string[] = [];

	async hangUpIfLeft(peerID: string): Promise<void> {
		this.hungUpIfLeft.push(peerID);
	}

	/** Registered peer-disconnect handlers — invoke {@link emitPeerDisconnect} to simulate a peer dropping. */
	readonly peerDisconnectHandlers: Set<(peerID: string) => void> = new Set();

	/** Mirrors Network.onPeerDisconnect: registers a handler and returns a disposer. */
	onPeerDisconnect(handler: (peerID: string) => void): () => void {
		this.peerDisconnectHandlers.add(handler);
		return () => this.peerDisconnectHandlers.delete(handler);
	}

	/** Test helper: simulate a peer disconnect, invoking every registered handler. */
	emitPeerDisconnect(peerID: string): void {
		for (const handler of this.peerDisconnectHandlers) handler(peerID);
	}

	isRunning(): boolean {
		return false;
	}
}
