val commonsIo = "2.6"
val scala = "2.13"

dependencies {
    implementation(libs.log4j.core)
    implementation(project(":shared"))
    // implementation("commented:out:1.0")
    implementation("commons-io:commons-io:$commonsIo")
    implementation(platform("org.springframework.boot:spring-boot-dependencies:2.5.0"))
    implementation("org.springframework.boot:spring-boot-starter-web")
    runtimeOnly(group = "org.postgresql", name = "postgresql", version = "42.7.7")
    implementation("org.example:unknown_${other}:1.0") { exclude(group = "org.slf4j", module = "slf4j-api") }
    testImplementation("junit:junit:4.13.2")
}
