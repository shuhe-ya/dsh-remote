/** Bridge plugin sessions into DSH's ConnectionAuthentication without copying core secrets. */
export function installNativeAuth(ctx, verify) {
	const peers = new Map();
	const pending = new Set();
	let active = true;
	const release = (sid) => {
		const entry = peers.get(sid);
		if (entry === undefined) return;
		peers.delete(sid);
		clearTimeout(entry.timer);
		const disposal = Promise.resolve(entry.peer.dispose()).catch(error => {
			ctx.logger.warn("dsh-remote: failed to dispose native session Peer", error);
		}).finally(() => pending.delete(disposal));
		pending.add(disposal);
	};
	const invalidate = (username = null, sid = null) => {
		for (const [id, entry] of peers) {
			if (username !== null && entry.username !== username) continue;
			if (sid !== null && id !== sid) continue;
			release(id);
		}
	};
	ctx.effect(() => () => {
		active = false;
		invalidate();
		return Promise.all([...pending]);
	}, "dsh-remote: native session Peers");
	ctx.connection.authentication.register({
		authenticate(request) {
			if (!active || request.signal?.aborted || request.socket?.destroyed) return;
			const headers = request.headers instanceof Headers
				? Object.fromEntries(request.headers) : request.headers;
			const verdict = verify({ headers });
			if (!verdict.ok || verdict.user.role !== "admin") return;
			let entry = peers.get(verdict.sid);
			if (entry?.peer.signal.aborted) { release(verdict.sid); entry = undefined; }
			if (entry === undefined) {
				const peer = ctx.connection.createPeer({ principal: { kind: "owner" }, interactions: "answer" });
				entry = { peer, username: verdict.user.username, timer: null };
				peers.set(verdict.sid, entry);
				const expire = () => {
					if (peers.get(verdict.sid) !== entry) return;
					const remaining = verdict.expiresAt - Date.now();
					if (remaining <= 0) { invalidate(null, verdict.sid); return; }
					entry.timer = setTimeout(expire, Math.min(remaining, 2_147_483_647));
					entry.timer.unref?.();
				};
				expire();
			}
			return entry.peer;
		}
	});
	return { invalidate };
}
