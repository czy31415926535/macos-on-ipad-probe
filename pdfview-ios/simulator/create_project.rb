require 'xcodeproj'

source = File.expand_path('..', __dir__)
project_path = File.expand_path(ARGV.fetch(0))
project = Xcodeproj::Project.new(project_path)
app = project.new_target(:application, 'PDFViewReader', :ios, '17.0', nil, :swift)
tests = project.new_target(:ui_test_bundle, 'PDFViewReaderUITests', :ios, '17.0', nil, :swift)
tests.add_dependency(app)

[[app, 'Sources'], [tests, 'UITests']].each do |target, directory|
  group = project.main_group.new_group(directory)
  Dir.glob(File.join(source, directory, '*.swift')).sort.each do |path|
    file = group.new_file(path)
    file.source_tree = '<absolute>'
    file.path = path
    target.source_build_phase.add_file_reference(file)
  end
  target.build_configurations.each do |configuration|
    settings = configuration.build_settings
    settings['TARGETED_DEVICE_FAMILY'] = '2'
    settings['GENERATE_INFOPLIST_FILE'] = 'YES'
    settings['SWIFT_VERSION'] = '5.0'
    settings['PRODUCT_BUNDLE_IDENTIFIER'] = target == app ? 'com.example.pdfviewreader' : 'com.example.pdfviewreader.uitests'
    settings['TEST_TARGET_NAME'] = app.name if target == tests
  end
end

project.save
scheme = Xcodeproj::XCScheme.new
scheme.configure_with_targets(app, tests, launch_target: true)
scheme.save_as(project_path, 'PDFViewReader', true)
