/*
    Copyright 2026 IT Brasil
    License AGPL-3.0 or later (https://www.gnu.org/licenses/agpl).
*/
import {VoipAgent, reconnectDelay} from "@voip_oca/services/voip_agent_service.esm";
import {advanceTime, after, animationFrame, expect, test} from "@odoo/hoot";
import {allowTranslations, patchWithCleanup} from "@web/../tests/web_test_helpers";

const PASSWORD = "s3cr3t-test-pw";

/*
    The fakes below mimic the vendored SIP.js 0.21.2 (static/lib/sip.js), not
    the service under test:
    - UserAgent.start() moves to Started BEFORE connecting (sip.js:8916-8917).
      If the connection fails the state stays Started, and a second start()
      only warns "already started" and resolves WITHOUT connecting
      (8911-8913). Only reconnect() retries the transport (8885-8892).
    - The transport leaves Connected -> onDisconnect fires, and only then
      (11203-11215).
    - A REGISTER sent over a disconnected transport yields an internal 503
      that reaches the delegate as onReject (10987-10989, 13348-13355); the
      Registerer goes to Unregistered BEFORE the delegate is called
      (7767-7771).
    - A refused refresh or an expired registration goes to Unregistered
      through stateChange only, the delegate is not called (7751-7758, 7589).
    - register() rejects with RequestPendingError while a REGISTER is pending.
*/
function setupAgent({
    failReconnects = 0,
    failStarts = 0,
    failCreation = false,
    registerStatus = 200,
    holdRegister = false,
    flap = false,
} = {}) {
    allowTranslations();
    const calls = {register: 0, unregister: 0, stop: 0, reconnect: 0, start: 0};
    const agents = [];
    const registerers = [];
    const net = {
        registerStatus,
        holdRegister,
        held: [],
        connects: 0,
        retryAfter: undefined,
    };
    class RequestPendingError extends Error {}
    class FakeTransport {
        state = "Disconnected";
        constructor(agent) {
            this.agent = agent;
        }
        isConnected() {
            return this.state === "Connected";
        }
        async connect() {
            net.connects++;
            if (net.connects <= failStarts) {
                throw new Error("network down");
            }
            if (
                net.connects > failStarts + 1 &&
                net.connects <= failStarts + 1 + failReconnects
            ) {
                throw new Error("network down");
            }
            this.state = "Connected";
            if (flap) {
                // Accepts the WebSocket and closes it right after
                setTimeout(() => this.drop(new Error("closed by server")), 10);
            }
        }
        drop(error) {
            if (this.state === "Connected") {
                this.state = "Disconnected";
                // Only leaving Connected fires onDisconnect (sip.js:11203-11215)
                this.agent.options.delegate.onDisconnect(error);
            }
        }
    }
    class FakeUserAgent {
        static makeURI(uri) {
            return uri;
        }
        constructor(options) {
            if (failCreation) {
                throw new Error(`bad config: ${JSON.stringify(options)}`);
            }
            this.options = options;
            this.state = "Initial";
            this.stops = 0;
            this.reconnects = 0;
            this.transport = new FakeTransport(this);
            agents.push(this);
        }
        isConnected() {
            return this.transport.isConnected();
        }
        start() {
            calls.start++;
            if (this.state === "Started") {
                return Promise.resolve();
            }
            this.state = "Started";
            return this.transport.connect();
        }
        async stop() {
            calls.stop++;
            this.stops++;
            this.state = "Stopped";
            this.transport.drop();
        }
        reconnect() {
            calls.reconnect++;
            this.reconnects++;
            if (this.state === "Stopped") {
                return Promise.reject(new Error("User agent stopped."));
            }
            return Promise.resolve().then(() => this.transport.connect());
        }
    }
    class FakeRegisterer {
        state = "Initial";
        waiting = false;
        listeners = [];
        stateChange = {addListener: (listener) => this.listeners.push(listener)};
        constructor(agent) {
            this.agent = agent;
            registerers.push(this);
        }
        transition(state) {
            if (this.state !== state) {
                this.state = state;
                for (const listener of this.listeners) {
                    listener(state);
                }
            }
        }
        expire() {
            // Refused refresh / expired registration: no delegate call
            this.transition("Unregistered");
        }
        register(options = {}) {
            calls.register++;
            if (this.waiting) {
                return Promise.reject(new RequestPendingError("Request pending"));
            }
            this.waiting = true;
            const respond = () => {
                this.waiting = false;
                let status = net.registerStatus;
                // Set before the state change, like sip.js:7584-7591
                this.retryAfter = net.retryAfter;
                if (!this.agent.isConnected()) {
                    status = 503;
                }
                const delegate = options.requestDelegate || {};
                if (status === 200) {
                    this.transition("Registered");
                    delegate.onAccept?.({message: {statusCode: 200}});
                } else {
                    this.transition("Unregistered");
                    delegate.onReject?.({
                        message: {statusCode: status, reasonPhrase: "rejected"},
                    });
                }
            };
            if (net.holdRegister) {
                net.held.push(respond);
            } else {
                Promise.resolve().then(respond);
            }
            return Promise.resolve();
        }
        async unregister() {
            calls.unregister++;
            this.transition("Unregistered");
        }
    }
    const inviters = [];
    class FakeInviter {
        state = "Establishing";
        listeners = [];
        stateChange = {addListener: (listener) => this.listeners.push(listener)};
        sessionDescriptionHandler = {
            remoteMediaStream: {},
            peerConnection: {getReceivers: () => []},
        };
        constructor(agent, target, options) {
            this.target = target;
            this.options = options || {};
            inviters.push(this);
        }
        invite(options = {}) {
            this.requestDelegate = options.requestDelegate || {};
            return Promise.resolve();
        }
    }
    const previous = window.SIP;
    window.SIP = {
        UserAgent: FakeUserAgent,
        Registerer: FakeRegisterer,
        Inviter: FakeInviter,
        RegistererState: {
            Initial: "Initial",
            Registered: "Registered",
            Unregistered: "Unregistered",
            Terminated: "Terminated",
        },
        SessionState: {
            Initial: "Initial",
            Establishing: "Establishing",
            Established: "Established",
            Terminating: "Terminating",
            Terminated: "Terminated",
        },
        version: "test",
    };
    after(() => {
        window.SIP = previous;
    });
    patchWithCleanup(VoipAgent.prototype, {
        get hasRtcSupport() {
            return true;
        },
        async loadSipLibrary() {
            return true;
        },
    });
    const notifications = [];
    const errors = [];
    const sticky = [];
    patchWithCleanup(console, {
        error: (...args) => errors.push(args.map(String).join(" ")),
    });
    const agent = new VoipAgent(
        {},
        {
            voip_oca: {
                mode: "prod",
                pbx_ws: "wss://pbx.example.com",
                pbx_username: "100",
                pbx_password: PASSWORD,
                pbx_domain: "pbx.example.com",
                status: "disconnected",
            },
            multi_tab: {isOnMainTab: () => false},
            orm: {call: async () => ({id: 1})},
            notification: {
                add: (message, options) => {
                    notifications.push(String(message));
                    if (options?.sticky) {
                        sticky.push(String(message));
                    }
                },
            },
            "mail.store": {
                "voip.call": {insert: (call) => ({...call, update: () => null})},
            },
        }
    );
    after(() => agent.stop());
    return {
        agent,
        agents,
        registerers,
        inviters,
        calls,
        net,
        notifications,
        errors,
        sticky,
    };
}

test("reconnect delay grows and caps at 30s", () => {
    expect(reconnectDelay(0)).toBe(1000);
    expect(reconnectDelay(1)).toBe(2000);
    expect(reconnectDelay(5)).toBe(30000);
    expect(reconnectDelay(20)).toBe(30000);
});

test("honors agentConfig overrides from other modules", async () => {
    patchWithCleanup(VoipAgent.prototype, {
        get agentConfig() {
            return {...super.agentConfig, extraOption: "turn"};
        },
    });
    const {agents} = setupAgent();
    await animationFrame();
    expect(agents[0].options.extraOption).toBe("turn");
});

test("reconnect never gives up", async () => {
    const {agent, agents, calls, notifications, errors} = setupAgent({
        failReconnects: 10,
    });
    await animationFrame();
    expect(agent.voip.status).toBe("connected");
    const registers = calls.register;
    agents[0].transport.drop(new Error("connection lost"));
    await animationFrame();
    for (let attempt = 0; attempt < 9; attempt++) {
        await advanceTime(reconnectDelay(attempt));
        await animationFrame();
    }
    expect(calls.reconnect).toBe(10);
    expect(agent.voip.status).toBe("reconnecting");
    // One report per drop cycle, not one per attempt
    expect(errors.length).toBe(1);
    expect(notifications.length).toBe(1);
    expect(notifications.some((text) => text.includes("reload"))).toBe(false);
    await advanceTime(reconnectDelay(9));
    await animationFrame();
    expect(calls.reconnect).toBe(11);
    expect(agent.voip.status).toBe("connected");
    expect(calls.register).toBe(registers + 1);
});

test("unregisters on pagehide", async () => {
    const {calls} = setupAgent();
    await animationFrame();
    window.dispatchEvent(new Event("pagehide"));
    await animationFrame();
    expect(calls.unregister).toBe(1);
    expect(calls.stop).toBe(1);
});

test("does not log the password", async () => {
    const {agent, notifications, errors} = setupAgent({failCreation: true});
    await animationFrame();
    expect(agent.voip.status).toBe("disconnected");
    expect(errors.length).toBe(1);
    expect(notifications.length).toBe(1);
    expect(errors.join(" ")).not.toInclude(PASSWORD);
    expect(notifications.join(" ")).not.toInclude(PASSWORD);
});

test("re-registers on pageshow from bfcache", async () => {
    const {calls} = setupAgent();
    await animationFrame();
    const registers = calls.register;
    window.dispatchEvent(new Event("pagehide"));
    await animationFrame();
    window.dispatchEvent(new PageTransitionEvent("pageshow", {persisted: false}));
    await animationFrame();
    expect(calls.register).toBe(registers);
    window.dispatchEvent(new PageTransitionEvent("pageshow", {persisted: true}));
    await animationFrame();
    expect(calls.register).toBe(registers + 1);
});

test("register rejection is handled and the status is not green", async () => {
    const {agent, calls, errors} = setupAgent({registerStatus: 500});
    await animationFrame();
    expect(calls.register).toBe(1);
    expect(errors.length > 0).toBe(true);
    expect(agent.voip.status).not.toBe("connected");
});

test("stale agent is discarded on pageshow from bfcache", async () => {
    const {agent, agents, calls} = setupAgent({failReconnects: 1});
    await animationFrame();
    agents[0].transport.drop(new Error("connection lost"));
    await animationFrame();
    expect(agents[0].reconnects).toBe(1);
    window.dispatchEvent(new Event("pagehide"));
    window.dispatchEvent(new PageTransitionEvent("pageshow", {persisted: true}));
    await animationFrame();
    expect(agents.length).toBe(2);
    expect(agents[0].stops >= 1).toBe(true);
    await advanceTime(60000);
    await animationFrame();
    expect(agents[0].reconnects).toBe(1);
    expect(agents[1].reconnects).toBe(0);
    expect(calls.start).toBe(2);
    expect(agent.voip.status).toBe("connected");
});

test("keeps retrying when start fails", async () => {
    const {agent, agents, calls} = setupAgent({failStarts: 2});
    await animationFrame();
    expect(agent.voip.status).toBe("reconnecting");
    await advanceTime(reconnectDelay(0));
    await animationFrame();
    await advanceTime(reconnectDelay(1));
    await animationFrame();
    expect(agents[0].isConnected()).toBe(true);
    expect(calls.register >= 1).toBe(true);
    expect(agent.voip.status).toBe("connected");
});

test("no timer is armed after stop", async () => {
    const {agent, agents, calls} = setupAgent({failReconnects: 100});
    await animationFrame();
    agents[0].transport.drop(new Error("connection lost"));
    agent.stop();
    await animationFrame();
    await advanceTime(60000);
    await animationFrame();
    expect(calls.reconnect <= 1).toBe(true);
    const after_stop = calls.reconnect;
    await advanceTime(60000);
    await animationFrame();
    expect(calls.reconnect).toBe(after_stop);
});

test("configures the keep alive interval", async () => {
    const {agents} = setupAgent();
    await animationFrame();
    expect(agents[0].options.transportOptions.keepAliveInterval).toBe(25);
});

test("refused renewal goes yellow and retries", async () => {
    const {agent, registerers, calls} = setupAgent();
    await animationFrame();
    expect(agent.voip.status).toBe("connected");
    registerers[0].expire();
    await animationFrame();
    expect(agent.voip.status).toBe("reconnecting");
    await advanceTime(reconnectDelay(0));
    await animationFrame();
    expect(calls.register).toBe(2);
    expect(agent.voip.status).toBe("connected");
});

test("REGISTER 503 retries", async () => {
    const {agent, net, calls} = setupAgent({registerStatus: 503});
    await animationFrame();
    expect(calls.register).toBe(1);
    expect(agent.voip.status).toBe("reconnecting");
    net.registerStatus = 200;
    await advanceTime(reconnectDelay(0));
    await animationFrame();
    expect(calls.register).toBe(2);
    expect(agent.voip.status).toBe("connected");
});

test("REGISTER 401 turns red, sticky notice and no retry", async () => {
    const {agent, calls, sticky} = setupAgent({registerStatus: 401});
    await animationFrame();
    expect(agent.voip.status).toBe("disconnected");
    expect(sticky.length).toBe(1);
    await advanceTime(120000);
    await animationFrame();
    expect(calls.register).toBe(1);
    expect(agent.voip.status).toBe("disconnected");
});

test("RequestPendingError retries", async () => {
    const {agent, agents, net, calls} = setupAgent({holdRegister: true});
    await animationFrame();
    expect(calls.register).toBe(1);
    agents[0].transport.drop(new Error("connection lost"));
    await animationFrame();
    // The first REGISTER is still pending: register() rejects
    expect(calls.register).toBe(2);
    // The pending REGISTER ends with 408 (Timer F): never a 200
    net.holdRegister = false;
    net.registerStatus = 408;
    net.held.shift()();
    await animationFrame();
    expect(agent.voip.status).toBe("reconnecting");
    net.registerStatus = 200;
    await advanceTime(reconnectDelay(0));
    await animationFrame();
    // "connected" comes from the NEW attempt
    expect(calls.register).toBe(3);
    expect(agent.voip.status).toBe("connected");
});

test("server that accepts and drops the socket is throttled", async () => {
    const {net} = setupAgent({flap: true});
    for (let i = 0; i < 120; i++) {
        await advanceTime(1000);
        await animationFrame();
    }
    // 0, ~0, 1, 2, 4, 8, 16, 30, 30... seconds apart
    expect(net.connects >= 6).toBe(true);
    expect(net.connects <= 12).toBe(true);
});

test("honors Retry-After of a 503", async () => {
    const {net, calls} = setupAgent({registerStatus: 503});
    net.retryAfter = 120;
    await animationFrame();
    expect(calls.register).toBe(1);
    await advanceTime(119000);
    await animationFrame();
    expect(calls.register).toBe(1);
    await advanceTime(1500);
    await animationFrame();
    expect(calls.register).toBe(2);
});

test("a transport drop after 401 keeps the status red", async () => {
    const {agent, agents, calls, notifications} = setupAgent({registerStatus: 401});
    await animationFrame();
    expect(agent.voip.status).toBe("disconnected");
    agents[0].transport.drop(new Error("connection lost"));
    await animationFrame();
    await advanceTime(60000);
    await animationFrame();
    expect(agent.voip.status).toBe("disconnected");
    expect(notifications.length).toBe(1);
    expect(calls.reconnect).toBe(0);
});

test("two pageshow in a row leave a single active agent", async () => {
    const {agent, agents, calls} = setupAgent();
    await animationFrame();
    window.dispatchEvent(new Event("pagehide"));
    window.dispatchEvent(new PageTransitionEvent("pageshow", {persisted: true}));
    window.dispatchEvent(new PageTransitionEvent("pageshow", {persisted: true}));
    await animationFrame();
    await animationFrame();
    const active = agents.filter((item) => item.state === "Started");
    expect(active.length).toBe(1);
    expect(agent.voip.status).toBe("connected");
    agents[agents.length - 1].transport.drop(new Error("connection lost"));
    await animationFrame();
    expect(calls.reconnect).toBe(1);
    expect(agent.voip.status).toBe("connected");
});

function spyAudio(agent) {
    const audio = {tones: [], stops: 0, remote: 0};
    patchWithCleanup(agent, {
        playTone(tone) {
            audio.tones.push(tone);
        },
        stopTone() {
            audio.stops++;
        },
        setCallAudio() {
            audio.remote++;
        },
    });
    return audio;
}

test("an outgoing call rings back and asks for early media", async () => {
    const {agent, inviters} = setupAgent();
    const audio = spyAudio(agent);
    await agent.call({number: "947121791"});
    // The ringback tone, not the dial tone of a phone off the hook
    expect(audio.tones).toEqual(["ringbacktone"]);
    expect(inviters).toHaveLength(1);
    // The answer of a 183 starts the media (and its ICE) before the 200
    expect(inviters[0].options.earlyMedia).toBe(true);
});

test("early media replaces the ringback with the audio of the network", async () => {
    const {agent, inviters} = setupAgent();
    const audio = spyAudio(agent);
    await agent.call({number: "947121791"});
    const inviter = inviters[0];
    inviter.requestDelegate.onProgress({message: {statusCode: 183, body: "v=0"}});
    expect(audio.stops).toBe(1);
    expect(audio.remote).toBe(1);
    // A track added later (the network sends its audio) is played too
    expect(typeof inviter.sessionDescriptionHandler.remoteMediaStream.onaddtrack).toBe(
        "function"
    );
});

test("a ringing without session description keeps the ringback", async () => {
    const {agent, inviters} = setupAgent();
    const audio = spyAudio(agent);
    await agent.call({number: "947121791"});
    inviters[0].requestDelegate.onProgress({message: {statusCode: 180, body: ""}});
    expect(audio.stops).toBe(0);
    expect(audio.remote).toBe(0);
});

test("the SIP objects are kept raw, out of the reactive agent", async () => {
    // The agent is a reactive proxy: an object read from it comes back wrapped.
    // SIP.js compares its dialogs by identity (the early media dialog of the
    // 183 against the confirmed one of the 200), so a wrapped Inviter took
    // the same dialog for a fork and hung up every answered call (BYE 488).
    const {agent, agents, registerers, inviters} = setupAgent();
    spyAudio(agent);
    await animationFrame();
    expect(agent.agent).toBe(agents.at(-1));
    expect(agent.registerer).toBe(registerers.at(-1));
    await agent.call({number: "947121791"});
    expect(agent.session).toBe(inviters[0]);
});

test("an incoming session is kept raw", async () => {
    const {agent} = setupAgent();
    const invitation = {
        remoteIdentity: {uri: {user: "947121791"}},
        stateChange: {addListener: () => null},
    };
    await agent.onInvite(invitation);
    expect(agent.session).toBe(invitation);
});

test("a call already ended when its answer arrives does not stay in call", async () => {
    // SIP.js still calls onAccept after it hung up the call itself
    const {agent, inviters} = setupAgent();
    spyAudio(agent);
    let accepted = 0;
    agent.voip.acceptCall = () => accepted++;
    await agent.call({number: "947121791"});
    const inviter = inviters[0];
    inviter.state = "Terminated";
    await inviter.requestDelegate.onAccept({});
    await animationFrame();
    expect(accepted).toBe(0);
    expect(agent.voip.inCall).toBe(false);
    expect(agent.session).toBe(false);
});

test("calling without a number warns and does not ring", async () => {
    const {agent, inviters, notifications} = setupAgent();
    const audio = spyAudio(agent);
    await agent.call({number: ""});
    expect(audio.tones).toEqual([]);
    expect(inviters).toHaveLength(0);
    expect(agent.voip.inCall).not.toBe(true);
    expect(notifications.at(-1)).toBe("There is no number to call.");
});

test("does not wait the default 5 s of ICE gathering", async () => {
    // SIP.js answers (and sends an INVITE) only when every interface finished
    // its candidates, or after iceGatheringTimeout (5 s by default). A VPN or
    // an interface without route to the STUN server never finishes: each call
    // waited the 5 s. The PBX has a public address and does full ICE, so the
    // candidates of the first second are enough.
    const {agents} = setupAgent();
    await animationFrame();
    const timeout =
        agents[0].options.sessionDescriptionHandlerFactoryOptions?.iceGatheringTimeout;
    expect(timeout).toBeGreaterThan(0);
    expect(timeout).toBeLessThan(5000);
});
