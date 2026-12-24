FROM eclipse-temurin:21-jdk-alpine AS build
WORKDIR /src
COPY App.java .
RUN javac App.java
FROM eclipse-temurin:21-jre-alpine
COPY --from=build /src/App.class /app/App.class
ENTRYPOINT ["java", "-cp", "/app", "App"]
