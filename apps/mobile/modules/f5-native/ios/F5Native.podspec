Pod::Spec.new do |s|
  s.name           = 'F5Native'
  s.version        = '1.0.0'
  s.summary        = 'Live Activities, widget snapshots and the share outbox for F5.'
  s.author         = 'F5'
  s.homepage       = 'https://github.com/lopes-felipe/f5'
  s.license        = { :type => 'MIT' }
  s.platforms      = { :ios => '17.0' }
  s.source         = { :git => '' }
  s.static_framework = true
  s.swift_version  = '5.9'
  s.dependency 'ExpoModulesCore'
  s.frameworks     = 'ActivityKit', 'WidgetKit'
  s.pod_target_xcconfig = { 'DEFINES_MODULE' => 'YES', 'SWIFT_COMPILATION_MODE' => 'wholemodule' }
  s.source_files   = '**/*.swift'
end
