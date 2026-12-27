import Foundation
import Vision

// On-device only. A negative OCR result never establishes image rights.
let request = VNRecognizeTextRequest()
request.recognitionLevel = .accurate
request.usesLanguageCorrection = false
request.recognitionLanguages = ["en-US", "ru-RU"]
let data = FileHandle.standardInput.readDataToEndOfFile()
try VNImageRequestHandler(data: data, options: [:]).perform([request])
for region in request.results ?? [] {
    if let line = region.topCandidates(1).first { print(line.string) }
}
