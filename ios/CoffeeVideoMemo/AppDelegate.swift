import UIKit
#if canImport(GoogleMaps)
import GoogleMaps
#endif

@main
class AppDelegate: UIResponder, UIApplicationDelegate {
  static var orientationLockMask: UIInterfaceOrientationMask = .landscape

  func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    #if canImport(GoogleMaps)
    if let apiKey = Bundle.main.object(forInfoDictionaryKey: "GOOGLE_MAPS_API_KEY") as? String,
       !apiKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      GMSServices.provideAPIKey(apiKey)
    }
    #endif

    NotificationCenter.default.addObserver(
      forName: Notification.Name("CoffeeVideoMemoOrientationPolicyChanged"),
      object: nil,
      queue: .main
    ) { notification in
      let policy = (notification.userInfo?["policy"] as? String) ?? "landscape"
      let nextMask: UIInterfaceOrientationMask
      switch policy {
      case "portrait":
        nextMask = .portrait
      case "all-but-upside-down":
        nextMask = .allButUpsideDown
      default:
        nextMask = .landscape
      }
      AppDelegate.orientationLockMask = nextMask

      for scene in UIApplication.shared.connectedScenes {
        guard let windowScene = scene as? UIWindowScene else { continue }
        if #available(iOS 16.0, *) {
          let prefs = UIWindowScene.GeometryPreferences.iOS(interfaceOrientations: nextMask)
          windowScene.requestGeometryUpdate(prefs) { _ in }
        }
        for window in windowScene.windows {
          window.rootViewController?.setNeedsUpdateOfSupportedInterfaceOrientations()
        }
      }
    }

    return true
  }

  func application(
    _ application: UIApplication,
    supportedInterfaceOrientationsFor window: UIWindow?
  ) -> UIInterfaceOrientationMask {
    return AppDelegate.orientationLockMask
  }
}
