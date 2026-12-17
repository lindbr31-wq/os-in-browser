import codeMap from "./code-map.json" with { type: "json" };

const sharedBytes = new Uint8Array(13);
const sharedView = new DataView(sharedBytes.buffer);
const screenshare = document.getElementById("screenshare");
const clientCursor = document.getElementById("client-cursor");
let pointerMovementChannel, pointerClickChannel, keyboardTypeChannel, pointerScrollChannel, clipboardSyncChannel;
let lastClipboardValue;
const heldButtons = new Set();
const heldKeys = new Set();

export default class ClientPeer extends RTCPeerConnection {
	static #Init = {
		iceServers: [
			{ urls: "stun:stun.l.google.com:19302" }
		]
	};

	signalingWs = null;
	#remoteDescriptionReady = Promise.withResolvers();

	constructor (signalingUrl) {
		// Pointer lock makes events added to "screenshare" element not work since document.documentElement is the one requesting for pointer lock - a child of "window".
		super(ClientPeer.#Init);
		window.alert("Make sure to click to view the screenshare!");

		this.signalingWs = new WebSocket(signalingUrl);
		const pingInterval = setInterval(() => this.#sendWSMessage("ping"), 1337);
		this.signalingWs.addEventListener("close", () => clearInterval(pingInterval));
		this.signalingWs.addEventListener("message", this.#onTrickleICEMessage.bind(this));
		this.signalingWs.addEventListener("open", () => {
			this.addTransceiver("video", {
				direction: "recvonly"
			});

			this.addTransceiver("audio", {
				direction: "recvonly"
			});

			this.#initializeDataChannels();
		});

		this.addEventListener("track", ClientPeer.#OnTrack.bind(ClientPeer));
		this.addEventListener("negotiationneeded", this.#onNegotiationNeeded.bind(this));
		this.addEventListener("connectionstatechange", this.#onConnectionStateChange.bind(this));
		this.addEventListener("icecandidate", this.#onICECandidate.bind(this));

		ClientPeer.#SetRemoteControlMode(true);
	}

	async #onNegotiationNeeded() {
		if (this.signalingState !== "stable") return;

		const offer = await this.createOffer();
		await this.setLocalDescription(offer);
		this.#sendWSMessage("offer", this.localDescription);
	}

	#initializeDataChannels() {
		// maybe remove negotiated, idk
		pointerMovementChannel = this.createDataChannel("pointer-movement", {
			ordered: false,
			maxRetransmits: 0,
			negotiated: true,
			id: 0
		});

		pointerClickChannel = this.createDataChannel("pointer-click", {
			ordered: true,
			negotiated: true,
			id: 1
		});

		pointerScrollChannel = this.createDataChannel("pointer-scroll", {
			ordered: false,
			maxRetransmits: 0,
			negotiated: true,
			id: 2
		});

		keyboardTypeChannel = this.createDataChannel("keyboard-type", {
			ordered: true,
			negotiated: true,
			id: 3
		});

		clipboardSyncChannel = this.createDataChannel("clipboard-sync", {
            ordered: true,
            negotiated: true,
            id: 4
        });

		clipboardSyncChannel.addEventListener("message", ({ data }) => {
			if (typeof(navigator.clipboard?.writeText) !== "function" || !document.hasFocus()) return;
			navigator.clipboard.writeText(data);
		});
	}

	#onConnectionStateChange() {
		const { connectionState, signalingWs } = this;
		switch (connectionState) {
			case "failed": {
				window.alert("Connection to the remote desktop failed, retrying connection...");
				if (signalingWs.readyState === signalingWs.OPEN) {
					this.restartIce();
				} else {
					this.close();
				}
				break;
			};

			case "disconnected": {
				window.alert("Disconnected from the remote desktop, retrying connection...");
				break;
			}

			case "closed": {
				window.alert("Remote desktop connection was closed.");
				signalingWs.close();
				ClientPeer.#SetRemoteControlMode(false);
				break;
			};

			default: {
				console.error(`Unknown connection state: ${connectionState}`);
				break;
			}
		}
	}

	#onICECandidate({ candidate }) {
		if (candidate) this.#sendWSMessage("ice-candidate", candidate);
	}

	async #onTrickleICEMessage(event) {
		let data;
		try { data = JSON.parse(event.data); } catch { return; }

		switch (data.type) {
			case "answer": {
				await this.setRemoteDescription(data.message);
				this.#remoteDescriptionReady.resolve();
				break;
			}

			case "ice-candidate": {
				await this.#remoteDescriptionReady.promise;
				await this.addIceCandidate(data.message);
				break;
			}

			case "ping": break;

			default: {
				console.error(`Unknown packet type: ${data.type}`);
				break;
			}
		}
	}

	#sendWSMessage(type, message) {
		const { signalingWs } = this;
		if (signalingWs.readyState === signalingWs.OPEN) {
			signalingWs.send(JSON.stringify({ type, message }));
		}
	}

	static #OnTrack(event) {
		// Keep receiver-side buffering as small as the browser allows for a live
		// desktop. Apply hints only after attaching the stream, so unsupported
		// hints can never prevent video from appearing.
		screenshare.srcObject = event.streams[0] ?? new MediaStream([event.track]);
		try { event.receiver.jitterBufferTarget = 0; } catch {}
		try { event.receiver.playoutDelayHint = 0; } catch {}
		screenshare.play().catch((error) => {
			console.warn("Video autoplay is waiting for user interaction:", error);
		});
	}

	static #SetRemoteControlMode(isInRemoteControlMode) {
		screenshare.hidden = !isInRemoteControlMode;
	}
}

window.addEventListener("onpointerrawupdate" in window ? "pointerrawupdate" : "pointermove", onPointerMove);
window.addEventListener("pointerdown", onPointerDown);
window.addEventListener("pointerup", onPointerUp);
window.addEventListener("contextmenu", (event) => event.preventDefault());
window.addEventListener("blur", releaseHeldInputs);
window.addEventListener("pagehide", releaseHeldInputs);
window.addEventListener("visibilitychange", () => {
	if (document.hidden) releaseHeldInputs();
});

window.addEventListener("keydown", onKeyDown); // Could do tabindex=0 but then they can just press tab again - also, this is more reliable, and screenshare is basically the whole screen anyways.
window.addEventListener("keyup", onKeyUp);

window.addEventListener("wheel", onScroll);

if ("onclipboardchange" in navigator.clipboard) {
	navigator.clipboard.addEventListener("clipboardchange", syncClipboard);
	window.addEventListener("focus", syncClipboard);
} /* else {
	setInterval(syncClipboard, 134);
} */

function onPointerMove(event) {
	clientCursor.hidden = false;
	// The SVG arrow's hotspot is at roughly (3px, 2px), not its top-left.
	clientCursor.style.transform = `translate(${event.clientX - 3}px, ${event.clientY - 2}px)`;

	if (pointerMovementChannel?.readyState !== "open") return;
	event.preventDefault();

	// The video is stretched to the full browser viewport, so map the pointer
	// proportionally to the actual captured frame (including after resize).
	const rect = screenshare.getBoundingClientRect();
	const desktopWidth = screenshare.videoWidth || rect.width;
	const desktopHeight = screenshare.videoHeight || rect.height;
	const desktopX = Math.max(0, Math.min(desktopWidth - 1,
		Math.floor((event.clientX - rect.left) / rect.width * desktopWidth)));
	const desktopY = Math.max(0, Math.min(desktopHeight - 1,
		Math.floor((event.clientY - rect.top) / rect.height * desktopHeight)));

	sharedView.setUint8(0, 0);
	sharedView.setUint32(1, desktopX, true);
	sharedView.setUint32(5, desktopY, true);
	pointerMovementChannel.send(sharedBytes.subarray(0, 9));
}

function onPointerUp(event) {
	return onPointerButtonEvent(false, event);
};

function onPointerDown(event) {
	return onPointerButtonEvent(true, event);
};

function onKeyUp(event) {
	return onKeyButtonEvent(false, event);
}

function onKeyDown(event) {
	return onKeyButtonEvent(true, event);
}

function onPointerButtonEvent(isDown, event) {
	if (pointerClickChannel?.readyState !== "open") return;
	event.preventDefault();

	if (isDown) triggerImmersiveMode();

	if (isDown) heldButtons.add(event.button);
	else heldButtons.delete(event.button);

	sharedView.setUint8(0, isDown ? 1 : 0); // isDown
	sharedView.setUint8(1, event.button);
	pointerClickChannel.send(sharedBytes.subarray(0, 2));
}

function onKeyButtonEvent(isDown, event) {
	if (keyboardTypeChannel?.readyState !== "open" || event.repeat) return;
	event.preventDefault();

	if (isDown) triggerImmersiveMode();

	if (!(event.code in codeMap)) {
		console.error(`"${event.code}" does not have a corresponding value in code-map.json`);
		return;
	}

	const key = codeMap[event.code];
	if (isDown) heldKeys.add(key);
	else heldKeys.delete(key);

	sharedView.setUint8(0, isDown ? 1 : 0); // isDown
	sharedView.setUint8(1, key);

	keyboardTypeChannel.send(sharedBytes.subarray(0, 2));
}

function releaseHeldInputs() {
	for (const button of heldButtons) {
		if (pointerClickChannel?.readyState === "open") {
			sharedView.setUint8(0, 0);
			sharedView.setUint8(1, button);
			pointerClickChannel.send(sharedBytes.subarray(0, 2));
		}
	}
	heldButtons.clear();

	for (const key of heldKeys) {
		if (keyboardTypeChannel?.readyState === "open") {
			sharedView.setUint8(0, 0);
			sharedView.setUint8(1, key);
			keyboardTypeChannel.send(sharedBytes.subarray(0, 2));
		}
	}
	heldKeys.clear();
}

function onScroll(event) {
	if (pointerScrollChannel?.readyState !== "open") return;
	event.preventDefault();

	sharedView.setUint8(0, event.deltaMode);
	sharedView.setFloat32(1, event.deltaX, true);
	sharedView.setFloat32(5, event.deltaY, true);
	sharedView.setFloat32(9, event.deltaZ, true); // unsupported in pynput
	pointerScrollChannel.send(sharedBytes.subarray(0, 13));
}

async function triggerImmersiveMode() {
	if (!document.hasFocus()) return;

	syncClipboard();
	await screenshare.play();
}

async function syncClipboard() {
	if (clipboardSyncChannel?.readyState !== "open" || !document.hasFocus() || typeof(navigator.clipboard?.readText) !== "function") return;

	const currentClipboardValue = await navigator.clipboard.readText();
	if (typeof(currentClipboardValue) === "string" && currentClipboardValue !== lastClipboardValue) {
		lastClipboardValue = currentClipboardValue;
		clipboardSyncChannel.send(currentClipboardValue);
	}
}