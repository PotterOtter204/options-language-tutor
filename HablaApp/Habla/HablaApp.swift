import SwiftUI

@main
struct HablaApp: App {
    @State private var engine = Engine()

    init() {
        Fonts.register()
        AudioSession.configure()  // before anything plays, so sound follows AirPods from the start
    }

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(engine)
                .preferredColorScheme(.light)
                .overlay(alignment: .top) { ModelBanner().animation(.easeOut(duration: 0.25), value: ModelActivity.shared.phase) }
                .task {
                    await Backend.start()
                    await engine.boot()
                }
                #if DEBUG && os(macOS)
                .onAppear { DebugShot.schedule() }
                #endif
                #if os(macOS)
                .frame(minWidth: 420, minHeight: 640)
                #endif
        }
        #if os(macOS)
        .defaultSize(width: 1200, height: 780)
        .windowStyle(.hiddenTitleBar)
        .commands {
            CommandGroup(replacing: .newItem) {}
            CommandMenu("Practice") {
                Button("Home") { engine.show(.home) }.keyboardShortcut("1")
                Button("Almanac") { engine.show(.almanac) }.keyboardShortcut("2")
                Button("Settings") { engine.show(.settings) }.keyboardShortcut(",")
                Button("Session Replay") { engine.openReplay() }.keyboardShortcut("r", modifiers: [.command, .shift])
                Divider()
                Button("Have a Conversation") { engine.startConversation() }.keyboardShortcut("t")
            }
            CommandMenu("Characters") {
                ForEach(Array(Stage.variants.enumerated()), id: \.element.id) { i, v in
                    Button((Stage.shared.variant == v ? "✓ " : "") + v.label + " — " + v.note) { Stage.shared.setVariant(v.id) }
                        .keyboardShortcut(KeyEquivalent(Character(String(i + 1))), modifiers: [.command, .option])
                }
                Divider()
                Button("Play: Talk") { Stage.shared.preview("talk") }.keyboardShortcut("y", modifiers: [.command, .option])
                Button("Play: Listening") { Stage.shared.preview("listen") }.keyboardShortcut("l", modifiers: [.command, .option])
                Button("Play: Right") { Stage.shared.preview("right") }.keyboardShortcut("r", modifiers: [.command, .option])
                Button("Play: Missed") { Stage.shared.preview("missed") }.keyboardShortcut("m", modifiers: [.command, .option])
                Button("Play: Thinking") { Stage.shared.preview("think") }.keyboardShortcut("k", modifiers: [.command, .option])
                Button("Play: Idle") { Stage.shared.preview("idle") }.keyboardShortcut("i", modifiers: [.command, .option])
            }
        }
        #endif
    }
}

/// A phone shows one page at a time; a wide window opens the book: contents, the feed on the
/// left-hand page and the character's plate on the right.
struct RootView: View {
    @Environment(Engine.self) private var engine

    var body: some View {
        GeometryReader { geo in
            ZStack {
                Papel.paper.ignoresSafeArea()
                if engine.connecting {
                    MonoLabel("Opening…", color: Papel.mute)
                } else if let problem = engine.connectionError {
                    ConnectionPage(problem: problem)
                } else if engine.replayOpen {
                    #if os(macOS)
                    ReplayPage().onAppear { Stage.shared.setActive(false) }
                    #endif
                } else if engine.screen == .home {
                    HomePage()
                        .frame(maxWidth: 640)
                        .padding(.top, geo.size.width >= 900 ? 28 : 0)
                        .onAppear { Stage.shared.setActive(false) }
                } else if geo.size.width >= 900 {
                    SpreadLayout()
                } else {
                    PhoneLayout(height: geo.size.height + geo.safeAreaInsets.top)
                }
                Grain()
            }
        }
        .foregroundStyle(Papel.ink)
    }
}

struct ConnectionPage: View {
    @Environment(Engine.self) private var engine
    let problem: String
    @State private var address = API.server

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            MonoLabel("Habla", color: Papel.verm)
            Text("Could not start").font(.serif(44, display: true)).tracking(-1)
            Text(problem).font(.serif(18, italic: true)).foregroundStyle(Papel.mute)
            Rule().frame(width: 34)
            MonoLabel("Cloud service (grading and conversations)", color: Papel.mute)
            TextField(API.defaultServer, text: $address)
                .textFieldStyle(.plain)
                .font(.mono(15, weight: .regular))
                .autocorrectionDisabled()
                #if os(iOS)
                .textInputAutocapitalization(.never)
                .keyboardType(.URL)
                #endif
                .padding(.bottom, 6)
                .overlay(alignment: .bottom) { Rule(color: Papel.hairline) }
            TextLink("Try again", color: Papel.verm) {
                API.server = address
                Task { await engine.boot() }
            }
        }
        .frame(maxWidth: 420, alignment: .leading)
        .padding(28)
    }
}
