cask "soundbin" do
  arch arm: "arm64", intel: "x64"

  version "3.2.0"
  sha256 :no_check

  url "https://github.com/ylan58117-svg/SoundBin-Open/releases/download/v#{version}/SoundBin-#{version}-macOS-#{arch}.dmg"
  name "SoundBin"
  desc "Zero-dependency desktop SFX asset manager, acoustic search & DAW handoff studio"
  homepage "https://github.com/ylan58117-svg/SoundBin-Open"

  app "SoundBin.app"

  postflight do
    system_command "/usr/bin/xattr", args: ["-cr", "#{appdir}/SoundBin.app"]
  end

  zap trash: [
    "~/Library/Application Support/SoundBin",
    "~/Library/Preferences/com.soundbin.app.plist",
    "~/Library/Saved Application State/com.soundbin.app.savedState",
  ]
end
