import SwiftUI
import CoreText

/// Papel: a printed phrasebook. Paper, ink, and two spot colours.
enum Papel {
    static let paper = Color(red: 0.949, green: 0.918, blue: 0.855)
    static let paperDeep = Color(red: 0.910, green: 0.871, blue: 0.788)
    static let ink = Color(red: 0.110, green: 0.102, blue: 0.090)
    static let verm = Color(red: 0.894, green: 0.278, blue: 0.169)
    static let teal = Color(red: 0.114, green: 0.416, blue: 0.431)
    static let mute = ink.opacity(0.48)
    static let faint = ink.opacity(0.28)
    static let hairline = ink.opacity(0.20)
}

enum Fonts {
    private static var descriptors: [String: CTFontDescriptor] = [:]

    /// Load the bundled faces once, before any view is drawn.
    static func register() {
        for name in ["Fraunces", "Fraunces-Italic", "IBMPlexMono-Regular", "IBMPlexMono-Medium", "IBMPlexMono-SemiBold"] {
            guard let url = Bundle.main.url(forResource: name, withExtension: "ttf") else { continue }
            CTFontManagerRegisterFontsForURL(url as CFURL, .process, nil)
            if let list = CTFontManagerCreateFontDescriptorsFromURL(url as CFURL) as? [CTFontDescriptor], let first = list.first {
                descriptors[name] = first
            }
        }
    }

    static func descriptor(_ name: String) -> CTFontDescriptor? { descriptors[name] }
}

extension Font {
    /// Fraunces. `display` uses the high-contrast optical size the mockups set their headlines in.
    static func serif(_ size: CGFloat, italic: Bool = false, weight: CGFloat = 400, display: Bool = false) -> Font {
        guard let base = Fonts.descriptor(italic ? "Fraunces-Italic" : "Fraunces") else {
            return italic ? .system(size: size, design: .serif).italic() : .system(size: size, design: .serif)
        }
        let opsz = display ? 144 : min(144, max(9, size))
        let axes: [NSNumber: NSNumber] = [
            NSNumber(value: 0x6F70_737A): NSNumber(value: Double(opsz)),  // opsz
            NSNumber(value: 0x7767_6874): NSNumber(value: Double(weight)),  // wght
        ]
        let d = CTFontDescriptorCreateCopyWithAttributes(base, [kCTFontVariationAttribute: axes] as CFDictionary)
        return Font(CTFontCreateWithFontDescriptor(d, size, nil))
    }

    /// IBM Plex Mono, for the little interface text there is.
    static func mono(_ size: CGFloat, weight: Font.Weight = .medium) -> Font {
        let name = weight == .semibold ? "IBMPlexMono-SemiBold" : weight == .regular ? "IBMPlexMono-Regular" : "IBMPlexMono-Medium"
        guard let base = Fonts.descriptor(name) else { return .system(size: size, weight: weight, design: .monospaced) }
        return Font(CTFontCreateWithFontDescriptor(base, size, nil))
    }
}

/// Small spaced capitals: section labels, entry numbers, controls.
struct MonoLabel: View {
    let text: String
    var color: Color = Papel.ink
    var size: CGFloat = 10.5

    init(_ text: String, color: Color = Papel.ink, size: CGFloat = 10.5) {
        self.text = text
        self.color = color
        self.size = size
    }

    var body: some View {
        Text(text.uppercased())
            .font(.mono(size))
            .tracking(size * 0.14)
            .foregroundStyle(color)
            .lineLimit(1)
    }
}

struct Rule: View {
    var color: Color = Papel.ink
    var body: some View { Rectangle().fill(color).frame(height: 1) }
}

/// A plain typeset control: spaced capitals, underlined.
struct TextLink: View {
    let title: String
    var color: Color = Papel.ink
    let action: () -> Void

    init(_ title: String, color: Color = Papel.ink, action: @escaping () -> Void) {
        self.title = title
        self.color = color
        self.action = action
    }

    var body: some View {
        Button(action: action) {
            MonoLabel(title, color: color, size: 11.5)
                .padding(.bottom, 4)
                .overlay(alignment: .bottom) { Rectangle().fill(color).frame(height: 1) }
                .padding(.vertical, 10)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}

/// The rubber stamp that is the only celebration on the page.
struct StampMark: View {
    let text: String
    let color: Color
    var angle: Double = -7
    @State private var landed = false

    var body: some View {
        Text(text.uppercased())
            .font(.mono(12, weight: .semibold))
            .tracking(2.9)
            .foregroundStyle(color)
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(Papel.paper.opacity(0.75))
            .overlay(RoundedRectangle(cornerRadius: 4).stroke(color, lineWidth: 2.5))
            .padding(3.5)
            .overlay(RoundedRectangle(cornerRadius: 6).stroke(color, lineWidth: 1))
            .rotationEffect(.degrees(angle))
            .scaleEffect(landed ? 1 : 1.7)
            .opacity(landed ? 0.92 : 0)
            .onAppear { withAnimation(.spring(response: 0.3, dampingFraction: 0.55)) { landed = true } }
            .accessibilityLabel(text)
    }
}

/// Paper grain, laid over everything.
struct Grain: View {
    private static let tile: CGImage? = {
        let n = 192
        var rng = SystemRandomNumberGenerator()
        var px = [UInt8](repeating: 0, count: n * n * 4)
        for i in 0..<(n * n) {
            let a = UInt8.random(in: 0...255, using: &rng) > 150 ? UInt8.random(in: 0...26, using: &rng) : UInt8.random(in: 0...9, using: &rng)
            // premultiplied warm brown speck
            px[i * 4] = UInt8(UInt16(64) * UInt16(a) / 255)
            px[i * 4 + 1] = UInt8(UInt16(50) * UInt16(a) / 255)
            px[i * 4 + 2] = UInt8(UInt16(30) * UInt16(a) / 255)
            px[i * 4 + 3] = a
        }
        guard let provider = CGDataProvider(data: Data(px) as CFData) else { return nil }
        return CGImage(
            width: n, height: n, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: n * 4,
            space: CGColorSpaceCreateDeviceRGB(),
            bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.premultipliedLast.rawValue),
            provider: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent)
    }()

    var body: some View {
        if let tile = Self.tile {
            Image(decorative: tile, scale: 2)
                .resizable(resizingMode: .tile)
                .allowsHitTesting(false)
                .ignoresSafeArea()
        }
    }
}

extension View {
    /// Fraunces sets loose by default; headlines in the mockups are set tight.
    @ViewBuilder func tightLeading(_ factor: CGFloat = 0.92) -> some View {
        #if os(iOS)
        if #available(iOS 26.0, *) {
            self.lineHeight(.multiple(factor: factor))
        } else {
            self
        }
        #else
        // AppKit clips descenders on a tightened last line, so the Mac keeps the face's own leading
        self
        #endif
    }
}
