#import <React/RCTBridgeModule.h>

@interface RCT_EXTERN_MODULE(MediaAnalysisBridge, NSObject)

RCT_EXTERN_METHOD(extractVideoFrames
                  : (nonnull NSString *)videoPath sessionId
                  : (nonnull NSString *)sessionId intervalMs
                  : (nonnull NSNumber *)intervalMs maxFrames
                  : (nonnull NSNumber *)maxFrames resolve
                  : (RCTPromiseResolveBlock)resolve reject
                  : (RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(extractAudioSpectralFeatures
                  : (nonnull NSString *)videoPath sessionId
                  : (nonnull NSString *)sessionId windowMs
                  : (nonnull NSNumber *)windowMs resolve
                  : (RCTPromiseResolveBlock)resolve reject
                  : (RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(cancelMediaExtraction
                  : (nonnull NSString *)sessionId resolve
                  : (RCTPromiseResolveBlock)resolve reject
                  : (RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(cleanupSessionAnalysisTempFiles
                  : (nonnull NSString *)sessionId resolve
                  : (RCTPromiseResolveBlock)resolve reject
                  : (RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(classifyDripperVisualStates
                  : (nonnull NSArray *)framePaths timestampsMs
                  : (nonnull NSArray *)timestampsMs roiRect
                  : (nullable NSDictionary *)roiRect sessionId
                  : (nullable NSString *)sessionId resolve
                  : (RCTPromiseResolveBlock)resolve reject
                  : (RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(classifyAudioEventsWithTFLite
                  : (nonnull NSString *)videoPath sessionId
                  : (nonnull NSString *)sessionId resolve
                  : (RCTPromiseResolveBlock)resolve reject
                  : (RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(getTrainingExportsRootDirectory
                  : (RCTPromiseResolveBlock)resolve reject
                  : (RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(getVerificationBundlesRootDirectory
                  : (RCTPromiseResolveBlock)resolve reject
                  : (RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(extractTrainingFrameWithRoi
                  : (nonnull NSString *)videoPath timestampMs
                  : (nonnull NSNumber *)timestampMs outputDir
                  : (nonnull NSString *)outputDir baseName
                  : (nonnull NSString *)baseName roiRect
                  : (nullable NSDictionary *)roiRect resolve
                  : (RCTPromiseResolveBlock)resolve reject
                  : (RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(extractTrainingAudioClipWav
                  : (nonnull NSString *)videoPath startMs
                  : (nonnull NSNumber *)startMs endMs
                  : (nonnull NSNumber *)endMs outputDir
                  : (nonnull NSString *)outputDir baseName
                  : (nonnull NSString *)baseName resolve
                  : (RCTPromiseResolveBlock)resolve reject
                  : (RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(writeTrainingDatasetFile
                  : (nonnull NSString *)filePath content
                  : (nonnull NSString *)content resolve
                  : (RCTPromiseResolveBlock)resolve reject
                  : (RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(createZipArchive
                  : (nonnull NSString *)sourceDirPath zipFilePath
                  : (nonnull NSString *)zipFilePath resolve
                  : (RCTPromiseResolveBlock)resolve reject
                  : (RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(shareLocalFile
                  : (nonnull NSString *)filePath title
                  : (nonnull NSString *)title resolve
                  : (RCTPromiseResolveBlock)resolve reject
                  : (RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(copyMediaFileForExport
                  : (nonnull NSString *)sourceVideoPath destFilePath
                  : (nonnull NSString *)destFilePath resolve
                  : (RCTPromiseResolveBlock)resolve reject
                  : (RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(copyConfirmedImageToExport
                  : (nonnull NSString *)sourcePath destFilePath
                  : (nonnull NSString *)destFilePath expectedSha256
                  : (nullable NSString *)expectedSha256 resolve
                  : (RCTPromiseResolveBlock)resolve reject
                  : (RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(getBundledModelsStatus
                  : (RCTPromiseResolveBlock)resolve reject
                  : (RCTPromiseRejectBlock)reject)

@end


#import <UIKit/UIKit.h>

@interface BrewFeedback : NSObject <RCTBridgeModule>
@end

@implementation BrewFeedback
RCT_EXPORT_MODULE()
+ (BOOL)requiresMainQueueSetup { return NO; }
RCT_EXPORT_METHOD(symbols:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject) {
  dispatch_async(dispatch_get_main_queue(), ^{
    NSMutableDictionary *images = [NSMutableDictionary dictionary];
    NSDictionary *names = @{@"camera": @"camera", @"library": @"photo.on.rectangle", @"map": @"map", @"settings": @"gearshape"};
    for (NSString *key in names) {
      UIImage *symbol = [UIImage systemImageNamed:names[key]];
      if (!symbol) continue;
      UIGraphicsImageRenderer *renderer = [[UIGraphicsImageRenderer alloc] initWithSize:symbol.size];
      NSData *png = [renderer PNGDataWithActions:^(UIGraphicsImageRendererContext *context) {
        [symbol drawAtPoint:CGPointZero];
      }];
      if (png) images[key] = [@"data:image/png;base64," stringByAppendingString:[png base64EncodedStringWithOptions:0]];
    }
    resolve(images);
  });
}
RCT_EXPORT_METHOD(notification:(BOOL)success) {
  dispatch_async(dispatch_get_main_queue(), ^{
    UINotificationFeedbackGenerator *generator = [UINotificationFeedbackGenerator new];
    [generator notificationOccurred:success ? UINotificationFeedbackTypeSuccess : UINotificationFeedbackTypeError];
  });
}
@end
