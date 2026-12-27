import Foundation

/// An arrow of the remote held in the player, at the pace Android repeats a held key.
public enum HeldArrow {
    /// How long the first step stands alone.
    public static let pause = 0.5
    public static let every = 0.05

    /// How far one step goes, in seconds of the film.
    public static func step(after held: TimeInterval) -> Double { held < 1 ? 10 : held < 3 ? 30 : held < 6 ? 60 : 120 }
}
