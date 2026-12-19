#import <React/RCTBridgeModule.h>

@interface RCT_EXTERN_MODULE(EquipmentTFLiteBridge, NSObject)

RCT_EXTERN_METHOD(getEquipmentModelStatus
                  : (RCTPromiseResolveBlock)resolve reject
                  : (RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(classifyEquipmentInRegions
                  : (nonnull NSString *)filePath leftRegion
                  : (nonnull NSDictionary *)leftRegion centerRegion
                  : (nonnull NSDictionary *)centerRegion resolve
                  : (RCTPromiseResolveBlock)resolve reject
                  : (RCTPromiseRejectBlock)reject)

@end
