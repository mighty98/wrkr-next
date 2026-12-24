FROM maven:3.9-eclipse-temurin-21 AS build
WORKDIR /src
COPY pom.xml .
RUN mvn -q -B dependency:go-offline
COPY src ./src
RUN mvn -q -B -DskipTests package && cp target/rates-1.0.0.jar /rates.jar
FROM eclipse-temurin:21-jre-alpine
COPY --from=build /rates.jar /app/rates.jar
ENTRYPOINT ["java", "-jar", "/app/rates.jar"]
