import SwiftUI

// MARK: - phone: one page at a time

struct PhoneLayout: View {
    @Environment(Engine.self) private var engine
    /// Full height of the screen including the status bar.
    let height: CGFloat

    private var plate: CGFloat { (height * 0.54).rounded() }
    private var onPlate: Bool { engine.screen == .feed && engine.stageVisible }

    var body: some View {
        GeometryReader { geo in
            let inset = height - geo.size.height
            ZStack(alignment: .top) {
                Group {
                    switch engine.screen {
                    case .feed: FeedPage(wide: false, plateSpace: onPlate ? plate - inset : 0)
                    case .home: EmptyView()
                    case .almanac: AlmanacPage()
                    case .settings: SettingsPage()
                    }
                }
                .frame(maxWidth: 560)
                .frame(maxWidth: .infinity)

                // The plate runs to the top edge of the screen, under the status bar
                StageView()
                    .frame(height: plate)
                    .overlay(alignment: .bottom) { Rule() }
                    .offset(y: -inset)
                    .opacity(onPlate ? 1 : 0)
                    // The character eases in (and leaves at once), so they are not suddenly there
                    .animation(onPlate ? .easeOut(duration: 0.3) : nil, value: onPlate)
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)

                if onPlate {
                    Button { engine.show(.home) } label: {
                        MonoLabel(engine.feedTitle + " ▾")
                            .padding(.horizontal, 9)
                            .padding(.vertical, 7)
                            .background(Papel.paper)
                            .overlay(Rectangle().stroke(Papel.ink, lineWidth: 1))
                    }
                    .buttonStyle(.plain)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.leading, 20)
                    .padding(.top, 10)
                }
            }
        }
        .onChange(of: onPlate, initial: true) { _, on in Stage.shared.setActive(on) }
    }
}

// MARK: - wide window: the open book

struct SpreadLayout: View {
    @Environment(Engine.self) private var engine

    var body: some View {
        HStack(spacing: 0) {
            Sidebar()
                .frame(width: 214)
                .background(Papel.paperDeep.opacity(0.75))
                .overlay(alignment: .trailing) { Rectangle().fill(Papel.hairline).frame(width: 1) }

            Group {
                switch engine.screen {
                case .almanac: AlmanacPage(embedded: true)
                case .settings: SettingsPage(embedded: true)
                default: FeedPage(wide: true, plateSpace: 0)
                }
            }
            .frame(minWidth: 380, maxWidth: 520)
            .frame(maxWidth: .infinity)
            .padding(.horizontal, 16)

            // the gutter between the two pages
            LinearGradient(
                colors: [.clear, Papel.ink.opacity(0.07), Papel.ink.opacity(0.10), Papel.ink.opacity(0.03), .clear],
                startPoint: .leading, endPoint: .trailing
            )
            .frame(width: 34)

            PlatePage()
                .frame(minWidth: 380, maxWidth: .infinity)
        }
        .padding(.top, 30)
        .overlay(alignment: .top) {
            MonoLabel("Habla — " + engine.sceneName, color: Papel.mute).padding(.top, 9)
        }
        .ignoresSafeArea(edges: .top)
        .onAppear { Stage.shared.setActive(true) }
    }
}

struct Sidebar: View {
    @Environment(Engine.self) private var engine

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button { engine.show(.home) } label: {
                MonoLabel("← Home", color: Papel.mute).padding(.bottom, 14).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            ForEach(engine.scenes) { scene in
                let current = scene.key == engine.sceneKey
                Button { engine.enter(scene.key) } label: {
                    HStack(spacing: 10) {
                        Circle()
                            .fill(current ? Papel.verm : .clear)
                            .overlay(Circle().stroke(current ? Papel.verm : Papel.ink, lineWidth: 1.25))
                            .frame(width: 8, height: 8)
                        Text(scene.name).font(.serif(17)).foregroundStyle(scene.passed > 0 || current ? Papel.ink : Papel.mute)
                        Spacer(minLength: 4)
                        Text("\(scene.passed)/\(scene.total)").font(.serif(13)).foregroundStyle(Papel.mute)
                    }
                    .padding(.vertical, 10)
                    .overlay(alignment: .top) { Rule(color: Papel.hairline) }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                if current, !engine.lessons.isEmpty {
                    LessonList().padding(.bottom, 8)
                }
            }
            Rule(color: Papel.hairline)
            Spacer()
            Rule()
            Button { engine.show(engine.screen == .almanac ? .feed : .almanac) } label: {
                VStack(alignment: .leading, spacing: 8) {
                    Text("Almanac").font(.serif(22, italic: true))
                    MonoLabel(
                        "\(engine.scenes.reduce(0) { $0 + $1.knownPhrases }) known · \(engine.scenes.reduce(0) { $0 + $1.due }) due",
                        color: Papel.mute, size: 9.5)
                }
                .padding(.top, 14)
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            Button { engine.show(engine.screen == .settings ? .feed : .settings) } label: {
                MonoLabel("Settings", color: Papel.mute, size: 9.5).padding(.top, 14).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
        }
        .padding(.horizontal, 20)
        .padding(.top, 40)
        .padding(.bottom, 26)
    }
}

/// The active scene's lessons, under its row in the sidebar: where the learner is in the unit, and
/// a way into any lesson that is open.
private struct LessonList: View {
    @Environment(Engine.self) private var engine

    var body: some View {
        let open = LessonInfo.openIDs(engine.lessons)
        VStack(alignment: .leading, spacing: 0) {
            ForEach(engine.lessons) { l in
                let isOpen = open.contains(l.id)
                let here = l.id == engine.activeLesson?.id && engine.screen == .feed
                Button { engine.selectLesson(l.id) } label: {
                    HStack(alignment: .firstTextBaseline, spacing: 7) {
                        Text("\(l.number)")
                            .font(.serif(12, italic: true))
                            .foregroundStyle(isOpen ? Papel.verm : Papel.faint)
                            .frame(width: 10, alignment: .leading)
                        Text(l.title)
                            .font(.serif(13))
                            .foregroundStyle(here ? Papel.ink : isOpen ? Papel.mute : Papel.faint)
                            .lineLimit(1)
                        Spacer(minLength: 2)
                        if l.isCompleted {
                            Text("✓").font(.serif(12)).foregroundStyle(Papel.teal)
                        } else if here {
                            Circle().fill(Papel.verm).frame(width: 5, height: 5)
                        }
                    }
                    .padding(.vertical, 4)
                    .padding(.leading, 18)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(!isOpen)
            }
        }
    }
}

/// The right-hand page: the character's plate, and under it the line once it has been revealed.
struct PlatePage: View {
    @Environment(Engine.self) private var engine

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            StageView()
                .overlay(Rectangle().stroke(Papel.ink, lineWidth: 1))
                .accessibilityHidden(true)
            MonoLabel(engine.speakerName ?? engine.cast.name, color: Papel.verm).padding(.top, 16)
            Text(engine.caption.isEmpty ? " " : engine.caption)
                .font(.serif(28, display: true))
                .tracking(-0.5)
                .lineLimit(2, reservesSpace: true)
                .minimumScaleFactor(0.6)
                .padding(.top, 8)
                .animation(.easeOut(duration: 0.2), value: engine.caption)
        }
        .padding(.horizontal, 44)
        .padding(.top, 34)
        .padding(.bottom, 30)
    }
}
