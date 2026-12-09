#if DEBUG && os(macOS)
import AppKit
import WebKit

/// Development aid: `HABLA_SHOTS=/path/prefix:4,9,14` writes the window to prefix-4.png … at those
/// seconds after launch, so the Mac layout can be checked without screen-recording permission.
/// `HABLA_SIZE=400x860` sizes the window first (under 900 wide is the phone layout).
@MainActor
enum DebugShot {
    static func schedule() {
        guard let spec = ProcessInfo.processInfo.environment["HABLA_SHOTS"], let colon = spec.lastIndex(of: ":") else { return }
        let prefix = String(spec[..<colon])
        if let size = ProcessInfo.processInfo.environment["HABLA_SIZE"]?.split(separator: "x").compactMap({ Double($0) }), size.count == 2 {
            // The test size is not to be remembered: the frames saved before it are put back after every snapshot
            savedFrames = UserDefaults.standard.dictionaryRepresentation().filter { $0.key.hasPrefix("NSWindow Frame") }
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) {
                guard let window = NSApp.windows.first(where: { $0.isVisible && $0.contentView != nil }) else { return }
                window.setContentSize(NSSize(width: size[0], height: size[1]))
            }
        }
        for part in spec[spec.index(after: colon)...].split(separator: ",") {
            guard let seconds = Double(part) else { continue }
            DispatchQueue.main.asyncAfter(deadline: .now() + seconds) { take(to: "\(prefix)-\(part).png") }
        }
    }

    private static var savedFrames: [String: Any] = [:]

    private static func take(to path: String) {
        for (key, frame) in savedFrames { UserDefaults.standard.set(frame, forKey: key) }
        UserDefaults.standard.synchronize()
        guard let window = NSApp.windows.first(where: { $0.isVisible && $0.contentView != nil }), let view = window.contentView,
              let rep = view.bitmapImageRepForCachingDisplay(in: view.bounds)
        else { return }
        view.cacheDisplay(in: view.bounds, to: rep)
        let web = Stage.shared.webView!
        web.takeSnapshot(with: nil) { snapshot, _ in
            let image = NSImage(size: view.bounds.size)
            image.lockFocus()
            rep.draw(in: view.bounds)
            if let snapshot, web.window === window, !web.isHiddenOrHasHiddenAncestor {
                var r = web.convert(web.bounds, to: view)
                if view.isFlipped { r.origin.y = view.bounds.height - r.maxY }
                snapshot.draw(in: r)
            }
            image.unlockFocus()
            if let tiff = image.tiffRepresentation, let png = NSBitmapImageRep(data: tiff)?.representation(using: .png, properties: [:]) {
                try? png.write(to: URL(fileURLWithPath: path))
            }
        }
    }
}
#endif
