require "securerandom"

# ENV["IGNORED"] in a comment is not a boundary.
args = ARGV
name = ENV.fetch("PW_NAME", "-")
stdin = $stdin.read.to_s
content = File.exist?("input.txt") ? File.read("input.txt") : "-"
File.write("result.txt", "#{name}:#{content.strip}")
now = (Time.now.to_f * 1000).to_i
noise = SecureRandom.hex(8)
puts "args=#{args.join(',')}"
puts "name=#{name}"
puts "stdin=#{stdin.strip}"
puts "file=#{content.strip}"
puts "now=#{now}"
puts "random=#{noise}"
warn "probe done"
exit(args.first == "fail" ? 3 : 0)
